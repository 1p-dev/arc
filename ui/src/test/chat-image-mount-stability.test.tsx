/** @vitest-environment jsdom */

/**
 * Settled screenshots in a long reply mount ONCE.
 *
 * The operator's report of 2026-09-17 (tenant-1a2b3c4e 0.3.247): "there's a lot of
 * remounting when seeing images in the chat stream, between tool calls etc --
 * maybe other things too -- but images show it most."
 *
 * The chat behind it is one assistant reply driving a browser through the
 * `oc_nodes` tool. It repeats about thirty times inside ONE reply: an assistant
 * row carrying the step's prose and its tool call, then a `toolResult` row with
 * the screenshot. Every screenshot reaches the card as a workspace attachment:
 * the runtime's `before_message_write` hook stamps a `<chat-attachments>`
 * manifest on the assistant row that follows the capture
 * (`runtime/src/sessions/assistant-images-hooks.ts`), and the UI turns that
 * manifest back into an image block before the converter sees it
 * (`injectPersistedAttachments`, `ui/src/hooks/useChatSync.ts`). So the shape
 * the converter is handed for a manifest-bearing row is `[text, image]`.
 *
 * `UserImagePart` fades in on `onLoad`, so a remount of the image element is
 * exactly the blink the operator sees. This file counts mounts by DOM node
 * identity, keyed on the image's own `src`, across the states the reply really
 * passes through: each step streaming, each step settling into its durable rows,
 * a `chat.history` refetch that re-delivers everything as fresh objects, a step
 * with no screenshot, and a step that carries a `thinking` block.
 *
 * It runs the pipeline the way `AgentRuntimeProvider` runs it, INCLUDING the
 * end-anchored `INITIAL_WINDOW` slice, because a reply of thirty steps is more
 * rows than the window holds and where the window's left edge falls is part of
 * what decides a card's React identity.
 */

import type { ReactElement, ReactNode } from "react";
import { render } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

const holder = vi.hoisted(() => ({
  MessageContext: undefined as unknown as React.Context<unknown>,
}));
const thread = vi.hoisted(() => ({ isRunning: false }));

// One message context per rendered row, exactly as the real Thread gives each
// message component its own: a key change below shows up here as it would on
// screen, because React drops the provider and its subtree with it.
vi.mock("@assistant-ui/react", async () => {
  const { createContext, useContext } = await import("react");
  const MessageContext = createContext<unknown>({});
  holder.MessageContext = MessageContext;
  return {
    MessagePrimitive: {
      Root: ({ children }: { children: ReactNode }) => <div>{children}</div>,
    },
    useMessage: () => useContext(MessageContext),
  };
});

vi.mock("@assistant-ui/store", async () => {
  const { useContext } = await import("react");
  return {
    useAuiState: (selector: (state: { thread: { isRunning: boolean }; message: unknown }) => unknown) =>
      selector({ thread: { isRunning: thread.isRunning }, message: useContext(holder.MessageContext) }),
  };
});

vi.mock("@/components/assistant-ui/AgentRuntimeProvider", () => ({
  useChatComposer: () => ({ agentName: "main", sessionKey: "agent:main:aa:image-mounts" }),
  useChatIsCompacting: () => false,
}));

vi.mock("@/gateway/hooks", () => ({
  useGatewayStatus: () => ({ status: "connected", error: null }),
}));

vi.mock("@/monitors/hooks", () => ({
  useAgentList: () => [{ id: "main", name: "Mai" }],
}));

vi.mock("@/lib/agentAvatar", () => ({
  getAgentAvatarUrl: () => "/mai.png",
  handleAvatarError: vi.fn(),
}));

vi.mock("@/lib/avatarPop", () => ({ avatarPopClass: () => "" }));

vi.mock("@/components/chat/TeamChatMessageCard", () => ({
  TeamChatMessageCard: () => null,
  extractTeammateReplyFromToolResult: () => null,
}));

vi.mock("@/components/chat/AudioMessagePart", () => ({ AudioMessagePart: () => null }));
vi.mock("@/components/chat/TodoCard", () => ({ TodoCard: () => null }));
vi.mock("@/components/chat/SubagentInline", () => ({ SubagentInlineTranscript: () => null }));
vi.mock("@/contexts/SubagentInlineContext", () => ({
  useSubagentInline: () => ({ showInline: false }),
}));

vi.mock("@/components/assistant-ui/thread/activity", () => ({
  CliConsole: () => <div data-testid="cli-console" />,
  UserPromptCardWrapper: () => null,
  ToolCallDetail: () => null,
  ReasoningDetail: () => null,
}));

vi.mock("@/components/assistant-ui/thread/disclosure", async () => {
  const actual = await vi.importActual<typeof import("@/components/assistant-ui/thread/disclosure")>(
    "@/components/assistant-ui/thread/disclosure",
  );
  return { ...actual, ArtifactStreamingIndicator: () => null };
});

// The real image and file parts, because their mount is the thing under test.
// Only the menu and the clock are stubbed: both are unrelated and the menu
// pulls a dropdown that has nothing to say about mounting.
vi.mock("@/components/assistant-ui/thread/message-parts", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/components/assistant-ui/thread/message-parts")>();
  return {
    ...actual,
    MessageCopyButton: () => null,
    MessageOverflowMenu: () => null,
    MessageTime: () => null,
  };
});

// Prose, marked so a text segment's node identity can be followed too.
vi.mock("@/components/assistant-ui/thread/smart-text", () => ({
  SmartText: ({ text }: { text: string }) => <span data-prose>{text}</span>,
}));

import { AssistantMessage } from "@/components/assistant-ui/thread/AssistantMessage";
import { INITIAL_WINDOW, sliceTailWindow } from "@/lib/message-window";
import { CurrentReplyContext } from "@/components/assistant-ui/thread/contexts";
import { convertToThreadMessages, type RawChatMessage } from "@/lib/message-converter";

const WORKSPACE = "ws-main";
const SHOT_SELECTOR = 'img[src^="https://gw.test/"]';

/** The signed workspace URL the attachment pass rebuilds for a screenshot. It
 *  is stable for days (`GatewayClient.signedUrl` rounds to a shared window), so
 *  the same capture keeps the same `src` across refetches. */
function shotUrl(step: number): string {
  return `https://gw.test/__jobs__/workspace-file?workspaceId=${WORKSPACE}&path=media%2Fgenerated%2Fshot-${step}.png&expires=1&deviceId=dev&sig=aa`;
}

function shotBlock(step: number) {
  return {
    type: "image",
    source: { type: "url", url: shotUrl(step) },
    url: shotUrl(step),
    fileName: `shot-${step}.png`,
    mimeType: "image/png",
    size: 1024,
    workspaceId: WORKSPACE,
    path: `media/generated/shot-${step}.png`,
  };
}

type StepKind = "screenshot" | "no-image" | "thinking";

/**
 * The blocks one step of the reply contributes, in the shape the converter is
 * handed.
 *
 * `carriesShot` is the PREVIOUS step's capture: the manifest lands on the
 * assistant row after the tool result, which is why a step's picture sits above
 * the next step's prose.
 */
function stepBlocks(params: {
  step: number;
  kind: StepKind;
  carriesShot?: number;
  text?: string;
}): Record<string, unknown>[] {
  const blocks: Record<string, unknown>[] = [];
  if (params.kind === "thinking") {
    blocks.push({ type: "thinking", thinking: `Considering step ${params.step}.` });
  }
  blocks.push({ type: "text", text: params.text ?? `Step ${params.step}: driving the page.` });
  if (params.carriesShot !== undefined) blocks.push(shotBlock(params.carriesShot));
  // A manifest-bearing row reaches the converter as text plus media only -- the
  // attachment pass rebuilds its content from those two -- so a tool call
  // survives only on the steps that took no picture.
  if (params.carriesShot === undefined) {
    blocks.push({
      type: "toolCall",
      id: `call-${params.step}`,
      name: params.kind === "no-image" ? "exec" : "oc_nodes",
      input: { action: params.kind === "no-image" ? "run" : "screen_capture" },
    });
  }
  return blocks;
}

function assistantRow(params: {
  step: number;
  seq: number;
  kind: StepKind;
  carriesShot?: number;
}): RawChatMessage {
  return {
    role: "assistant",
    content: stepBlocks(params),
    messageId: `a-${params.step}`,
    transcriptSeqs: [params.seq],
  } as unknown as RawChatMessage;
}

/** The screenshot's own transcript row: two text lines and the base64 capture. */
function toolResultRow(params: { step: number; seq: number; kind: StepKind }): RawChatMessage {
  return {
    role: "toolResult",
    toolCallId: `call-${params.step}`,
    toolName: params.kind === "no-image" ? "exec" : "oc_nodes",
    content:
      params.kind === "no-image"
        ? [{ type: "text", text: "exit 0" }]
        : [
            { type: "text", text: "captured 1920x1080" },
            { type: "text", text: `MEDIA:/tmp/shot-${params.step}.png` },
            { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
          ],
    messageId: `t-${params.step}`,
    transcriptSeqs: [params.seq],
  } as unknown as RawChatMessage;
}

function userRow(seq: number): RawChatMessage {
  return {
    role: "user",
    content: "Drive the browser and show me each page.",
    messageId: "u-1",
    transcriptSeqs: [seq],
  } as RawChatMessage;
}

/** What a `chat.history` refetch hands back: the same rows, none of the same objects. */
function refetched(rows: RawChatMessage[]): RawChatMessage[] {
  return rows.map((row) => structuredClone(row));
}

/**
 * The thread reduced to what decides a remount: the provider's own end-anchored
 * window, the real converter, and one real `AssistantMessage` per converted
 * message keyed by message id, the way the thread's `ThreadMessageList` keys
 * it (assistant-ui's own list keys by position and is no longer drawn).
 */
function MiniThread({
  rows,
  windowSize = INITIAL_WINDOW,
}: {
  rows: RawChatMessage[];
  windowSize?: number;
}): ReactElement {
  const messages = convertToThreadMessages(sliceTailWindow(rows, windowSize));
  const Provider = (holder.MessageContext as React.Context<unknown>).Provider;
  const last = messages[messages.length - 1];
  return (
    <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
      <CurrentReplyContext.Provider value={thread.isRunning ? (last?.id ?? null) : null}>
        <div data-testid="thread">
          {messages.map((message) =>
            message.role === "assistant" ? (
              <Provider key={message.id} value={{ ...message, isLast: message === last }}>
                <AssistantMessage />
              </Provider>
            ) : null,
          )}
        </div>
      </CurrentReplyContext.Provider>
    </MemoryRouter>
  );
}

/** Counts first mounts and remounts of a family of nodes by their own identity. */
function mountTracker(selector: string, identify: (el: Element) => string) {
  const seen = new Map<string, Element>();
  let mounts = 0;
  let remounts = 0;
  return {
    sample() {
      for (const el of Array.from(document.querySelectorAll(selector))) {
        const key = identify(el);
        const previous = seen.get(key);
        if (previous === el) continue;
        if (previous) remounts += 1;
        else mounts += 1;
        seen.set(key, el);
      }
    },
    get mounts() {
      return mounts;
    },
    get remounts() {
      return remounts;
    },
  };
}

/**
 * The live overlay as `mergeStreamingIntoTimeline` builds it
 * (`ui/src/hooks/useChatSync.ts`): the streaming blocks are appended to the last
 * durable assistant row, marked as a further message of the same reply, and the
 * row is flagged `liveTail`. Only a reply with no durable assistant row yet gets
 * an overlay row of its own.
 */
function withLiveOverlay(rows: RawChatMessage[], blocks: Record<string, unknown>[]): RawChatMessage[] {
  const next = [...rows];
  let lastAssistant = -1;
  for (let i = next.length - 1; i >= 0; i--) {
    if (next[i].role === "assistant") {
      lastAssistant = i;
      break;
    }
  }
  if (lastAssistant < 0) {
    return [...next, { role: "assistant", content: blocks, liveTail: true } as unknown as RawChatMessage];
  }
  const last = next[lastAssistant] as RawChatMessage & { content: Record<string, unknown>[] };
  const joined = [{ ...blocks[0], messageStart: true }, ...blocks.slice(1)];
  next[lastAssistant] = {
    ...last,
    content: [...last.content, ...joined],
    liveTail: true,
  } as unknown as RawChatMessage;
  return next;
}

/**
 * Drive the reply the way it really arrives: each step's prose streams into the
 * live overlay, then settles into its own durable assistant row with the tool
 * result behind it, with a history refetch every few steps. Samples the trackers
 * after every render.
 */
function driveReply(params: {
  steps: number;
  firstSeq: number;
  windowSize?: number;
  kindFor?: (step: number) => StepKind;
  onFrame: () => void;
}): void {
  const kindFor = params.kindFor ?? (() => "screenshot" as StepKind);
  const rows: RawChatMessage[] = [userRow(params.firstSeq)];
  let seq = params.firstSeq + 1;

  const { rerender } = render(<MiniThread rows={rows} windowSize={params.windowSize} />);
  const draw = (next: RawChatMessage[]) => {
    rerender(<MiniThread rows={next} windowSize={params.windowSize} />);
    params.onFrame();
  };

  for (let step = 1; step <= params.steps; step++) {
    const kind = kindFor(step);
    const carriesShot = step > 1 && kindFor(step - 1) !== "no-image" ? step - 1 : undefined;
    thread.isRunning = true;

    // The step's prose arriving chunk by chunk, with no transcript seq of its own.
    draw(withLiveOverlay(rows, stepBlocks({ step, kind, carriesShot, text: `Step ${step}` })));
    draw(
      withLiveOverlay(rows, stepBlocks({ step, kind, carriesShot, text: `Step ${step}: driving` })),
    );

    // ... then the durable assistant row, and the tool result behind it.
    rows.push(assistantRow({ step, seq, kind, carriesShot }));
    seq += 1;
    draw([...rows]);
    rows.push(toolResultRow({ step, seq, kind }));
    seq += 1;
    draw([...rows]);

    // A history refetch every fourth step: the same rows, all fresh objects.
    if (step % 4 === 0) draw(refetched(rows));
  }

  thread.isRunning = false;
  draw([...rows]);
}

describe("a long screenshot reply keeps its settled images mounted", () => {
  beforeEach(() => {
    thread.isRunning = false;
  });

  it("mounts each screenshot once across thirty steps, a refetch and the window slide", () => {
    // Only the screenshots: the sender avatar is an <img> too, and the
    // responsive layout renders two of it with one src.
    const images = mountTracker(SHOT_SELECTOR, (el) => el.getAttribute("src") ?? "");
    const prose = mountTracker("[data-prose]", (el) => el.textContent ?? "");
    const progress = mountTracker("[data-testid='progress-line']", () => "progress-line");

    driveReply({
      steps: 30,
      firstSeq: 1_000,
      kindFor: (step) => (step === 7 ? "no-image" : step === 11 ? "thinking" : "screenshot"),
      onFrame: () => {
        images.sample();
        prose.sample();
        progress.sample();
      },
    });

    expect(images.mounts, "every screenshot is mounted at least once").toBeGreaterThan(20);
    expect(images.remounts, "a settled screenshot must never mount twice").toBe(0);
    expect(prose.remounts, "settled prose must never mount twice").toBe(0);
    expect(progress.remounts, "the progress line belongs to one card").toBeLessThanOrEqual(1);
  });

  it("keeps the other screenshots mounted when one of them cannot be signed", () => {
    // `injectPersistedAttachments` drops an attachment whose signed URL cannot
    // be built ("Skip unreachable media", `ui/src/hooks/useChatSync.ts`), which
    // one refetch across a reconnect is enough to cause. Every picture after the
    // missing one shifts its position in the message, so a positional key
    // unmounts and rebuilds the lot -- the same blink, from a different edge.
    const rows: RawChatMessage[] = [userRow(9_000)];
    let seq = 9_001;
    for (let step = 1; step <= 6; step++) {
      const carriesShot = step > 1 ? step - 1 : undefined;
      rows.push(assistantRow({ step, seq: seq++, kind: "screenshot", carriesShot }));
      rows.push(toolResultRow({ step, seq: seq++, kind: "screenshot" }));
    }

    const images = mountTracker(SHOT_SELECTOR, (el) => el.getAttribute("src") ?? "");
    const { rerender } = render(<MiniThread rows={rows} />);
    images.sample();
    expect(images.mounts, "five captures, one per step after the first").toBe(5);

    const withoutSecond = rows.map((row) => {
      const clone = structuredClone(row) as RawChatMessage & { content: unknown };
      if (row.role !== "assistant") return clone;
      clone.content = (clone.content as Record<string, unknown>[]).filter(
        (block) => block.path !== "media/generated/shot-2.png",
      ) as RawChatMessage["content"];
      return clone;
    });
    rerender(<MiniThread rows={withoutSecond} />);
    images.sample();
    rerender(<MiniThread rows={refetched(rows)} />);
    images.sample();

    expect(images.remounts, "only the capture that went away may mount again").toBe(1);
  });

  it("does not cut a reply in half at the window's left edge", () => {
    // The unit under the first case: where the window starts decides whether a
    // reply keeps one identity. Pinned directly so the rule survives a refactor
    // of the harness above.
    const rows: RawChatMessage[] = [userRow(1)];
    let seq = 2;
    for (let step = 1; step <= 10; step++) {
      rows.push(assistantRow({ step, seq: seq++, kind: "screenshot" }));
      rows.push(toolResultRow({ step, seq: seq++, kind: "screenshot" }));
    }

    // A window that lands inside the reply is pulled back to its first row.
    expect(sliceTailWindow(rows, 8)[0]).toBe(rows[1]);
    expect(sliceTailWindow(rows, 8)).toHaveLength(rows.length - 1);

    // One that already starts at a boundary is left alone, and a list that fits
    // is handed back whole (the same array, so the converter's identity check
    // upstream still short-circuits).
    const second = [...rows, userRow(100), ...rows.slice(1)];
    expect(sliceTailWindow(second, rows.length - 1)[0]).toBe(second[rows.length + 1]);
    expect(sliceTailWindow(rows, rows.length)).toBe(rows);
  });

  it("keeps a screenshot's src fixed once it has landed", () => {
    // A src change reloads the picture without any remount at all, which reads
    // as the same blink. Pin it separately.
    const byFilename = new Map<string, string>();
    let changes = 0;
    driveReply({
      steps: 12,
      firstSeq: 5_000,
      onFrame: () => {
        for (const el of Array.from(document.querySelectorAll(SHOT_SELECTOR))) {
          const alt = el.getAttribute("alt") ?? "";
          const src = el.getAttribute("src") ?? "";
          if (!alt) continue;
          const previous = byFilename.get(alt);
          if (previous !== undefined && previous !== src) changes += 1;
          byFilename.set(alt, src);
        }
      },
    });
    expect(changes, "a settled screenshot keeps its source").toBe(0);
  });
});
