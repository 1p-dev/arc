/** @vitest-environment jsdom */

// A user-role row a local source wrote that is not a person: an app on the
// OpenAI-compatible endpoints (#772), or a flow (#770). The runtime names it on
// the row's stored provenance, and the chat draws it under that name, never in
// the operator's bubble. Decided from the provenance, never from the text.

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
  FLOW_SOURCE_CHANNEL,
  HTTP_API_APP_NAME_MAX_CHARS,
  localSourceLabel,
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

  it("bounds an app's own name as the runtime does", () => {
    const author = readFileSync("../runtime/src/sessions/remote-author.ts", "utf8");
    expect(author).toContain(`export const HTTP_API_APP_NAME_MAX_CHARS = ${HTTP_API_APP_NAME_MAX_CHARS};`);
  });

  it("names the flow channel the way the runtime writes it", () => {
    const author = readFileSync("../runtime/src/sessions/remote-author.ts", "utf8");
    expect(author).toContain(`export const FLOW_SOURCE_CHANNEL = "${FLOW_SOURCE_CHANNEL}";`);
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
          __playerOne: { seq: 7 },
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
        __playerOne: { seq: 8 },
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

// The name an app gives itself (X-Title, the body's user, or the User-Agent's
// product), as the runtime stored it: shown in brackets, never trusted.
describe("an app's own name on the API", () => {
  it("is shown after the source when the row carries one", () => {
    const mapped = mapRawChatMessages([
      {
        role: "user",
        content: "deploy finished",
        provenance: { kind: "external_user", sourceChannel: OPENAI_HTTP_SOURCE_CHANNEL, app: { name: "Raycast" } },
        __playerOne: { seq: 10 },
      },
    ]);
    expect(mapped[0].localSource).toEqual({ kind: "api", name: "Raycast" });
    expect(localSourceLabel({ kind: "api", name: "Raycast" })).toBe("An app via the API (Raycast)");

    testState.message = {
      role: "user",
      content: [{ type: "text", text: "deploy finished" }],
      createdAt: new Date("2026-09-24T10:00:00.000Z"),
      metadata: { custom: { localSource: { kind: "api", name: "Raycast" } } },
    };
    render(
      <MemoryRouter initialEntries={["/chat"]} future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
        <UserMessage />
      </MemoryRouter>,
    );
    expect(screen.getByText("An app via the API (Raycast)")).toBeInTheDocument();
    expect(screen.queryByText("Operator Olga")).toBeNull();
  });

  it("is left out when the row has none, or only whitespace", () => {
    for (const app of [undefined, { name: "   " }, { name: 7 }, "Raycast"]) {
      expect(readLocalSource({ kind: "external_user", sourceChannel: OPENRESPONSES_HTTP_SOURCE_CHANNEL, app })).toEqual({
        kind: "api",
      });
    }
    expect(localSourceLabel({ kind: "api" })).toBe("An app via the API");
  });

  it("is bounded even if a stored row carries more", () => {
    const source = readLocalSource({
      kind: "external_user",
      sourceChannel: OPENAI_HTTP_SOURCE_CHANNEL,
      app: { name: `  ${"x".repeat(60)}  ` },
    });
    expect(source).toEqual({ kind: "api", name: "x".repeat(HTTP_API_APP_NAME_MAX_CHARS) });
  });

  it("never names a row that is not an app's", () => {
    expect(
      readLocalSource({ kind: "external_user", sourceChannel: "webchat", app: { name: "Raycast" } }),
    ).toBeUndefined();
  });
});

describe("a flow's message (#770)", () => {
  const FLOW_PROVENANCE = { kind: "internal_system", sourceChannel: "flow", flow: { name: "Daily digest", runId: "run-7" } };

  it("is lifted off the operator's side, named by its flow", () => {
    const mapped = mapRawChatMessages([
      { role: "user", content: "Summarise the inbox", provenance: FLOW_PROVENANCE, __playerOne: { seq: 9 } },
    ]);
    expect(mapped[0].localSource).toEqual({ kind: "flow", name: "Daily digest" });
    const converted = convertToThreadMessages(mapped);
    expect(converted[0].metadata?.custom).toMatchObject({ localSource: { kind: "flow", name: "Daily digest" } });
  });

  it("stays the flow's when its name did not arrive", () => {
    expect(readLocalSource({ kind: "internal_system", sourceChannel: "flow" })).toEqual({ kind: "flow" });
    // Any other platform row is not a flow's.
    expect(readLocalSource({ kind: "internal_system", sourceChannel: "webchat" })).toBeUndefined();
  });

  it("is drawn under the flow's name, never the operator's", () => {
    testState.message = {
      role: "user",
      content: [{ type: "text", text: "Summarise the inbox" }],
      createdAt: new Date("2026-09-24T10:00:00.000Z"),
      metadata: { custom: { localSource: { kind: "flow", name: "Daily digest" } } },
    };
    render(
      <MemoryRouter initialEntries={["/chat"]} future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
        <UserMessage />
      </MemoryRouter>,
    );
    expect(screen.getByText("Flow: Daily digest")).toBeInTheDocument();
    expect(screen.queryByText("Operator Olga")).toBeNull();
    expect(document.querySelector('[data-local-source="flow"]')).not.toBeNull();
  });
});
