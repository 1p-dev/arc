/** @vitest-environment jsdom */

/**
 * An Inbox entry is not a chat session: the real Thread, as the entry view mounts it (`emptyNotice={null}`), never shows
 * a chat's empty texts ("This sleep session has no messages.", "No messages yet"), read-only or answerable. The same
 * Thread without it still shows them (the control), so the guard is the entry's `emptyNotice`, not an accident of the
 * test's setup.
 */

import type { ReactNode } from "react";
import { act, cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { AssistantRuntimeProvider, useExternalStoreRuntime, type ThreadMessageLike } from "@assistant-ui/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";

import Thread from "@/components/assistant-ui/thread";
import { TooltipProvider } from "@/components/ui/tooltip";
import { AudioRecordingProvider } from "@/contexts/AudioRecordingContext";
import { ChatModelProvider } from "@/contexts/ChatModelContext";
import { ProjectProvider } from "@/contexts/ProjectContext";
import { SessionProvider } from "@/contexts/SessionContext";
import { VoiceSettingsProvider } from "@/contexts/VoiceSettingsContext";

vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));

const NO_MESSAGES: ThreadMessageLike[] = [];
const EMPTY_TEXTS = [/This sleep session has no messages/, /No messages yet/];

function EmptyChat({ children }: { children: ReactNode }) {
  const runtime = useExternalStoreRuntime({
    messages: NO_MESSAGES,
    isRunning: false,
    convertMessage: (m: ThreadMessageLike) => m,
    onNew: async () => {},
  });
  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <AudioRecordingProvider onSendAudio={async () => {}} onSendAudioChunk={async () => {}}>
        {children}
      </AudioRecordingProvider>
    </AssistantRuntimeProvider>
  );
}

async function mount(readOnly: boolean, inEntry: boolean) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    render(
      <QueryClientProvider client={queryClient}>
        <VoiceSettingsProvider>
          <TooltipProvider>
            <MemoryRouter>
              <ProjectProvider>
                <SessionProvider>
                  <ChatModelProvider agentId="planner">
                    <EmptyChat>
                      <Thread
                        placeholder="Write to Lumi..."
                        readOnly={readOnly}
                        readOnlyNotice="This entry takes no reply."
                        hideModelControls
                        hideVoiceCall
                        hideSpeakBack
                        {...(inEntry ? { emptyNotice: null } : {})}
                      />
                    </EmptyChat>
                  </ChatModelProvider>
                </SessionProvider>
              </ProjectProvider>
            </MemoryRouter>
          </TooltipProvider>
        </VoiceSettingsProvider>
      </QueryClientProvider>,
    );
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
}

const emptyTextShown = () => EMPTY_TEXTS.some((text) => screen.queryByText(text) !== null);

afterEach(() => cleanup());

describe("an Inbox entry never shows a chat's empty texts", () => {
  for (const readOnly of [true, false]) {
    const kind = readOnly ? "read-only" : "answerable";
    it(`the ${kind} entry with an empty thread draws no empty text`, async () => {
      await mount(readOnly, true);
      expect(emptyTextShown()).toBe(false);
    });

    it(`the control: the same ${kind} Thread outside an entry draws its chat empty text`, async () => {
      await mount(readOnly, false);
      expect(emptyTextShown()).toBe(true);
    });
  }
});
