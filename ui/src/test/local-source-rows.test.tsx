/** @vitest-environment jsdom */

// A user-role row a local source wrote that is not a person (#772): an app on
// the OpenAI-compatible endpoints. The runtime names it on the row's stored
// provenance, and the chat draws it under that name, never in the operator's
// bubble. Decided from the provenance, never from the text.

import { readFileSync } from "node:fs";
import type { ReactNode } from "react";
import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";

const testState = vi.hoisted(() => ({
  message: null as Record<string, unknown> | null,
}));

vi.mock("@assistant-ui/react", () => ({
  MessagePrimitive: {
    Root: ({ children, ...rest }: { children: ReactNode }) => (
      <div data-message-root {...rest}>
        {children}
      </div>
    ),
    Content: () => <span data-message-content />,
  },
  useMessage: () => testState.message,
}));

vi.mock("@/contexts/OperatorIdentityContext", () => ({
  useOperatorIdentity: () => ({ displayName: "Operator Olga", initials: "O", cardPath: "/manage/contacts", ready: true }),
}));

vi.mock("@/hooks/useJobAttentionState", () => ({
  useJobAttentionState: () => null,
  shouldSuppressTaskEvent: () => false,
}));

vi.mock("@/components/assistant-ui/AgentRuntimeProvider", () => ({
  useChatComposer: () => ({ agentName: "wanda", sendMessage: vi.fn() }),
  useChatIsCompacting: () => false,
}));

vi.mock("@/monitors/hooks", () => ({
  useAgentList: () => [{ id: "wanda", identity: { name: "Wanda" } }],
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => ({ httpBaseUrl: "https://example.test" }),
}));

vi.mock("@/components/chat/SubagentInline", () => ({
  SubagentInlineTranscript: () => null,
}));

import { UserMessage } from "@/components/assistant-ui/thread/UserMessage";
import {
  OPENAI_HTTP_SOURCE_CHANNEL,
  OPENRESPONSES_HTTP_SOURCE_CHANNEL,
  readLocalSource,
} from "@/lib/localSources";
import { convertToThreadMessages, mapRawChatMessages } from "@/lib/message-converter";

afterEach(() => cleanup());

describe("the runtime's names, copied", () => {
  it("names the two HTTP surfaces the way the runtime writes them", () => {
    const author = readFileSync("../runtime/src/sessions/remote-author.ts", "utf8");
    expect(author).toContain(`export const OPENAI_HTTP_SOURCE_CHANNEL = "${OPENAI_HTTP_SOURCE_CHANNEL}";`);
    expect(author).toContain(`export const OPENRESPONSES_HTTP_SOURCE_CHANNEL = "${OPENRESPONSES_HTTP_SOURCE_CHANNEL}";`);
  });
});

describe("an app's message on the API", () => {
  it.each([OPENAI_HTTP_SOURCE_CHANNEL, OPENRESPONSES_HTTP_SOURCE_CHANNEL])(
    "is lifted off the operator's side when the provenance names %s",
    (channel) => {
      const mapped = mapRawChatMessages([
        {
          role: "user",
          content: "hello from a script",
          provenance: { kind: "external_user", sourceChannel: channel },
          __openclaw: { seq: 7 },
        },
      ]);
      expect(mapped[0].localSource).toEqual({ kind: "api" });
      const converted = convertToThreadMessages(mapped);
      expect(converted[0].metadata?.custom).toMatchObject({ localSource: { kind: "api" } });
    },
  );

  it("leaves the operator's own typing where it was", () => {
    // The control: the same kind from the browser is the operator's.
    const mapped = mapRawChatMessages([
      {
        role: "user",
        content: "hello",
        provenance: { kind: "external_user", sourceChannel: "webchat" },
        __openclaw: { seq: 8 },
      },
    ]);
    expect(mapped[0].localSource).toBeUndefined();
    expect(readLocalSource({ kind: "internal_system", sourceChannel: OPENAI_HTTP_SOURCE_CHANNEL })).toBeUndefined();
  });

  it("is drawn under the app's name, never the operator's", () => {
    testState.message = {
      role: "user",
      content: [{ type: "text", text: "hello from a script" }],
      createdAt: new Date("2026-09-24T10:00:00.000Z"),
      metadata: { custom: { localSource: { kind: "api" } } },
    };
    render(
      <MemoryRouter initialEntries={["/chat"]} future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
        <UserMessage />
      </MemoryRouter>,
    );
    expect(screen.getByText("An app via the API")).toBeInTheDocument();
    expect(screen.queryByText("Operator Olga")).toBeNull();
    expect(document.querySelector('[data-local-source="api"]')).not.toBeNull();
  });
});
