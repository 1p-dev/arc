import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => {
  const request = vi.fn();
  return {
    gateway: {
      status: "disconnected",
      request,
      on: vi.fn(() => vi.fn()),
      onStatus: vi.fn(() => vi.fn()),
    },
    request,
  };
});

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => state.gateway,
  useGatewayStatus: () => ({ status: state.gateway.status }),
}));
vi.mock("@/monitors/hooks", () => ({
  useAgentList: () => [],
  useConnectedModels: () => ({ models: [], loading: false }),
}));

import { SystemNoticeCard } from "@/components/assistant-ui/thread/cards";
import {
  ChatModelProvider,
  useChatModelSendRef,
  useChatModelSessionKeyRef,
} from "@/contexts/ChatModelContext";

const CORRUPT =
  "Session history looks corrupted (tool call input missing). Start a new chat to carry on. If this keeps happening, delete the corrupted session transcript.";

const send = vi.fn();

function Wiring({ sessionKey }: { sessionKey: string }) {
  const sessionKeyRef = useChatModelSessionKeyRef();
  const sendRef = useChatModelSendRef();
  sessionKeyRef.current = sessionKey;
  sendRef.current = send;
  return null;
}

function renderCorruptCard() {
  return render(
    <ChatModelProvider agentId="main">
      <Wiring sessionKey="agent:main:aa:chat-1" />
      <SystemNoticeCard system={{ type: "api-error", severity: "error" }} text={CORRUPT} />
    </ChatModelProvider>,
  );
}

// There is no typed `/reset` (operator ruling, 2026-09-24): text like that is
// words to the model. The card's own button resets the chat through the RPC.
describe("the transcript-corrupt card's Start a new chat", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => cleanup());

  it("resets this chat through sessions.reset and sends nothing to the model", async () => {
    state.request.mockResolvedValue({ ok: true, payload: { ok: true, key: "agent:main:aa:chat-1" } });
    renderCorruptCard();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Start a new chat" }));
    });

    expect(state.request).toHaveBeenCalledWith("sessions.reset", { key: "agent:main:aa:chat-1", reason: "reset" });
    expect(send).not.toHaveBeenCalled();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("says the runtime's own sentence when the reset is refused, so a chat in the Trash is told to be restored first", async () => {
    state.request.mockResolvedValue({
      ok: false,
      error: {
        code: "INVALID_REQUEST",
        message: "This chat is in the Trash. Restore the chat from the Trash first.",
        details: { code: "chat_in_trash" },
      },
    });
    renderCorruptCard();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Start a new chat" }));
    });

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("This chat is in the Trash. Restore the chat from the Trash first.");
    expect(alert).not.toHaveTextContent("Try again");
    expect(send).not.toHaveBeenCalled();
  });

  it("passes any other refusal's sentence through as the runtime said it", async () => {
    state.request.mockResolvedValue({ ok: false, error: { code: "INVALID_REQUEST", message: "missing scope: operator.admin" } });
    renderCorruptCard();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Start a new chat" }));
    });

    expect(await screen.findByRole("alert")).toHaveTextContent("missing scope: operator.admin");
  });

  it("falls back to its own line when the runtime gave no sentence, or no answer", async () => {
    state.request.mockResolvedValueOnce({ ok: false, error: { code: "UNAVAILABLE", message: "  " } });
    renderCorruptCard();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Start a new chat" }));
    });
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not start a new chat. Try again.");

    state.request.mockRejectedValueOnce(new Error("not connected"));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Start a new chat" }));
    });
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not start a new chat. Try again.");
  });

  it("clears the refusal when the reset is tried again and goes through", async () => {
    state.request.mockResolvedValueOnce({
      ok: false,
      error: { code: "INVALID_REQUEST", message: "This chat is in the Trash. Restore the chat from the Trash first." },
    });
    renderCorruptCard();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Start a new chat" }));
    });
    expect(await screen.findByRole("alert")).toBeInTheDocument();

    state.request.mockResolvedValueOnce({ ok: true, payload: { ok: true, key: "agent:main:aa:chat-1" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Start a new chat" }));
    });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});
