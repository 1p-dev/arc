/** @vitest-environment jsdom */

/**
 * This chat › Name and picture in Chat settings: full-width inline editor, read-only guard, capability gating against
 * step-1 runtimes, and chat switching with unsaved fields or an in-flight save.
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const toast = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn() }));
const phone = vi.hoisted(() => ({ on: false }));
const orchestrationHandlers = vi.hoisted(() => new Set<(event: { type: string; entityId: string }) => void>());
vi.mock("sonner", () => ({ toast }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => phone.on }));
vi.mock("@/gateway/useOrchestrationEvents", async () => {
  const { useEffect } = await import("react");
  return {
    useOrchestrationEvents: (handler: (event: { type: string; entityId: string }) => void) => {
      useEffect(() => {
        orchestrationHandlers.add(handler);
        return () => { orchestrationHandlers.delete(handler); };
      }, [handler]);
    },
  };
});
vi.mock("@/monitors/hooks", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/monitors/hooks")>()),
  useAgentList: () => [{ id: "marlow", name: "Marlow" }, { id: "nova", name: "Nova" }],
}));
vi.mock("@/components/chat-settings/compaction/CompactionSettingsPage", () => ({ default: () => <p>Compaction body</p> }));

import { ChatSettingsButton } from "@/components/chat-settings/ChatSettingsButton";
import ThisChatNameAndPicturePage from "@/components/chat-settings/name-and-picture/ThisChatNameAndPicturePage";
import { NEW_CHAT_TITLE } from "@/components/session-helpers";
import type { GatewayClient } from "@/gateway/client";
import { GatewayContext } from "@/gateway/store";
import { BACK_LAYER_STATE_KEY } from "@/lib/back-closes";

const onLayerEntry = () => (window.history.state as Record<string, unknown> | null)?.[BACK_LAYER_STATE_KEY] === true;
const emitOrchestration = (event: { type: string; entityId: string }) => {
  act(() => { for (const handler of orchestrationHandlers) handler(event); });
};

const CHAT_A = "agent:marlow:aa:launch-review";
const CHAT_B = "agent:nova:aa:supplier-quotes";

function makeGateway(
  rows: Record<string, { title: string | null; agentId: string; avatarKind?: "initials" | "icon" | "image"; avatarValue?: string | null }>,
  options: {
    methods?: string[];
    capabilities?: string[];
    onRequest?: (method: string, params: Record<string, unknown>) => Promise<{ ok: boolean; payload?: unknown; error?: { message?: string } }> | undefined;
  } = {},
) {
  const request = vi.fn(async (method: string, params: Record<string, unknown> = {}) => {
    const custom = options.onRequest?.(method, params);
    if (custom) return custom;
    if (method === "sidebar.chats.get") {
      const key = String(params.sessionKey ?? "");
      const row = rows[key];
      return {
        ok: true,
        payload: {
          session: row
            ? {
                sessionKey: key,
                sessionId: "s1",
                agentId: row.agentId,
                title: row.title,
                avatarKind: row.avatarKind ?? "initials",
                avatarValue: row.avatarValue ?? null,
                unreadAgentCount: 0,
              }
            : null,
        },
      };
    }
    if (method === "project.avatar.icons.search") return { ok: true, payload: { icons: [] } };
    if (method === "sessions.title.set" || method === "sidebar.chats.set_picture") return { ok: true, payload: { ok: true } };
    return { ok: true, payload: {} };
  });
  const statusListeners = new Set<(status: string, error: string | null) => void>();
  const gateway = {
    status: "connected",
    error: null,
    features: {
      methods: options.methods ?? ["sidebar.chats.set_picture", "project.avatar.set"],
      events: [],
      capabilities: options.capabilities ?? ["avatar.initials", "chat.avatar.initials"],
    },
    onStatus: (listener: (status: string, error: string | null) => void) => {
      statusListeners.add(listener);
      return () => { statusListeners.delete(listener); };
    },
    on: () => () => {},
    request,
  } as unknown as GatewayClient;
  const setStatus = (next: string) => {
    (gateway as unknown as { status: string }).status = next;
    act(() => { for (const listener of statusListeners) listener(next, null); });
  };
  return { gateway, request, setStatus };
}

beforeEach(() => {
  phone.on = false;
  toast.error.mockClear();
  toast.success.mockClear();
});
afterEach(async () => {
  cleanup();
  phone.on = false;
  await waitFor(() => expect(onLayerEntry()).toBe(false));
});

describe("This chat › Name and picture", () => {
  it("draws the shared editor full-width with round preview and Save only, and saves in place", async () => {
    const { gateway, request } = makeGateway({
      [CHAT_A]: { title: "Weekly launch review", agentId: "marlow", avatarKind: "initials", avatarValue: '{"text":"WL","color":"teal"}' },
    });

    const { container } = render(
      <GatewayContext.Provider value={gateway}>
        <ThisChatNameAndPicturePage sessionKey={CHAT_A} readOnly={false} />
      </GatewayContext.Provider>,
    );

    const card = await waitFor(() => {
      const el = container.querySelector<HTMLElement>("[data-this-chat-name-and-picture]");
      expect(el).not.toBeNull();
      return el!;
    });
    expect(card).toHaveClass("w-full");
    expect(card.querySelector("[data-entry-picture]")).toHaveClass("rounded-full");
    expect(card.querySelector("[data-entry-picture]")).toHaveTextContent("WL");
    expect(within(card).queryByRole("button", { name: "Cancel" })).toBeNull();
    expect(within(card).getByLabelText("Name")).toHaveValue("Weekly launch review");
    expect(within(card).getByRole("button", { name: "Save" })).toBeDisabled();

    fireEvent.change(within(card).getByLabelText("Name"), { target: { value: "Launch checklist" } });
    fireEvent.click(within(card).getByRole("radio", { name: "Emerald" }));
    fireEvent.click(within(card).getByRole("button", { name: "Save" }));

    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Saved."));
    expect(within(card).getByRole("button", { name: "Save" })).toBeDisabled();
    expect(request).toHaveBeenCalledWith("sessions.title.set", { sessionKey: CHAT_A, title: "Launch checklist" });
    expect(request).toHaveBeenCalledWith("sidebar.chats.set_picture", {
      sessionKey: CHAT_A,
      picture: { kind: "initials", value: '{"text":"WL","color":"emerald"}' },
    });
  });

  it("shows a read-only chat without allowing edits, and renders nothing when sessionKey is null", async () => {
    const { gateway, request } = makeGateway({
      [CHAT_A]: { title: NEW_CHAT_TITLE, agentId: "marlow" },
    });

    const view = render(
      <GatewayContext.Provider value={gateway}>
        <ThisChatNameAndPicturePage sessionKey={CHAT_A} readOnly />
      </GatewayContext.Provider>,
    );

    const card = await waitFor(() => {
      const el = view.container.querySelector<HTMLElement>("[data-this-chat-name-and-picture]");
      expect(el).not.toBeNull();
      return el!;
    });
    // Unnamed chat derives automatic letters from its agent (Marlow -> MA).
    expect(card.querySelector("[data-entry-picture]")).toHaveTextContent(/^MA$/);
    expect(within(card).getByLabelText("Name")).toBeDisabled();
    expect(within(card).getByRole("textbox", { name: "Letters" })).toBeDisabled();
    expect(within(card).getByRole("radio", { name: "Teal" })).toBeDisabled();
    expect(within(card).getByRole("button", { name: "Save" })).toBeDisabled();
    expect(within(card).getByRole("button", { name: "Use automatic picture" })).toBeDisabled();
    expect(request).not.toHaveBeenCalledWith("sessions.title.set", expect.anything());
    expect(request).not.toHaveBeenCalledWith("sidebar.chats.set_picture", expect.anything());

    view.rerender(
      <GatewayContext.Provider value={gateway}>
        <ThisChatNameAndPicturePage sessionKey={null} readOnly={false} />
      </GatewayContext.Provider>,
    );
    expect(view.container.querySelector("[data-this-chat-name-and-picture]")).toBeNull();
  });

  it("clears unsaved edits immediately when the chat switches, never saving them onto the other chat", async () => {
    const { gateway, request } = makeGateway({
      [CHAT_A]: { title: "Alpha launch", agentId: "marlow" },
      [CHAT_B]: { title: "Beta quotes", agentId: "nova" },
    });

    const view = render(
      <GatewayContext.Provider value={gateway}>
        <ThisChatNameAndPicturePage sessionKey={CHAT_A} readOnly={false} />
      </GatewayContext.Provider>,
    );

    await waitFor(() => expect(screen.getByLabelText("Name")).toHaveValue("Alpha launch"));
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Unsaved draft for A" } });
    fireEvent.change(screen.getByRole("textbox", { name: "Letters" }), { target: { value: "AA" } });
    fireEvent.click(screen.getByRole("radio", { name: "Rose" }));
    expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();

    // Switch to CHAT_B without saving CHAT_A.
    view.rerender(
      <GatewayContext.Provider value={gateway}>
        <ThisChatNameAndPicturePage sessionKey={CHAT_B} readOnly={false} />
      </GatewayContext.Provider>,
    );

    await waitFor(() => expect(screen.getByLabelText("Name")).toHaveValue("Beta quotes"));
    expect(screen.getByRole("textbox", { name: "Letters" })).toHaveValue("");
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();

    // A new edit on CHAT_B writes only CHAT_B's own edit, never CHAT_A's unsaved fields.
    fireEvent.click(screen.getByRole("radio", { name: "Sky" }));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Saved."));
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    expect(request).not.toHaveBeenCalledWith("sessions.title.set", expect.anything());
    expect(request).toHaveBeenCalledWith("sidebar.chats.set_picture", {
      sessionKey: CHAT_B,
      picture: { kind: "initials", value: '{"color":"sky"}' },
    });
  });

  it("finishes both name and picture for the original chat if switched between saves without writing into the new chat's window", async () => {
    let finishRename: ((value: { ok: boolean; payload: { ok: boolean } }) => void) | null = null;
    const { gateway, request } = makeGateway(
      {
        [CHAT_A]: { title: "Alpha launch", agentId: "marlow" },
        [CHAT_B]: { title: "Beta quotes", agentId: "nova" },
      },
      {
        onRequest: (method) => {
          if (method === "sessions.title.set") {
            return new Promise((resolve) => { finishRename = resolve; });
          }
          return undefined;
        },
      },
    );

    const view = render(
      <GatewayContext.Provider value={gateway}>
        <ThisChatNameAndPicturePage sessionKey={CHAT_A} readOnly={false} />
      </GatewayContext.Provider>,
    );

    await waitFor(() => expect(screen.getByLabelText("Name")).toHaveValue("Alpha launch"));
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Alpha renamed" } });
    fireEvent.click(screen.getByRole("radio", { name: "Rose" }));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(finishRename).not.toBeNull());

    view.rerender(
      <GatewayContext.Provider value={gateway}>
        <ThisChatNameAndPicturePage sessionKey={CHAT_B} readOnly={false} />
      </GatewayContext.Provider>,
    );
    finishRename!({ ok: true, payload: { ok: true } });

    await waitFor(() => expect(screen.getByLabelText("Name")).toHaveValue("Beta quotes"));
    await waitFor(() =>
      expect(request).toHaveBeenCalledWith("sidebar.chats.set_picture", {
        sessionKey: CHAT_A,
        picture: { kind: "initials", value: '{"color":"rose"}' },
      }),
    );
    expect(request).not.toHaveBeenCalledWith("sidebar.chats.set_picture", expect.objectContaining({ sessionKey: CHAT_B }));
    expect(screen.getByLabelText("Name")).toHaveValue("Beta quotes");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
  });

  it("finishes the picture save after settings close between saves and toasts in plain words when the picture is refused", async () => {
    let finishRename: ((value: { ok: boolean; payload: { ok: boolean } }) => void) | null = null;
    const { gateway, request } = makeGateway(
      { [CHAT_A]: { title: "Alpha launch", agentId: "marlow" } },
      {
        onRequest: (method) => {
          if (method === "sessions.title.set") {
            return new Promise((resolve) => { finishRename = resolve; });
          }
          if (method === "sidebar.chats.set_picture") {
            return Promise.resolve({ ok: false, error: { message: "There is no such chat." } });
          }
          return undefined;
        },
      },
    );

    const view = render(
      <GatewayContext.Provider value={gateway}>
        <ThisChatNameAndPicturePage sessionKey={CHAT_A} readOnly={false} />
      </GatewayContext.Provider>,
    );

    await waitFor(() => expect(screen.getByLabelText("Name")).toHaveValue("Alpha launch"));
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Alpha renamed" } });
    fireEvent.click(screen.getByRole("radio", { name: "Rose" }));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(finishRename).not.toBeNull());

    view.unmount();
    finishRename!({ ok: true, payload: { ok: true } });

    await waitFor(() =>
      expect(request).toHaveBeenCalledWith("sidebar.chats.set_picture", {
        sessionKey: CHAT_A,
        picture: { kind: "initials", value: '{"color":"rose"}' },
      }),
    );
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith("Alpha renamed: The picture could not be saved: There is no such chat."),
    );
  });

  it("refreshes clean fields on session_index.updated without clobbering dirty edits, and allows editing again after Save", async () => {
    const rows: Record<string, { title: string | null; agentId: string; avatarKind?: "initials" | "icon" | "image"; avatarValue?: string | null }> = {
      [CHAT_A]: { title: "Alpha launch", agentId: "marlow" },
    };
    const { gateway, request } = makeGateway(rows, {
      onRequest: (method, params) => {
        if (method === "sessions.title.set") {
          rows[CHAT_A] = { ...rows[CHAT_A]!, title: String(params.title) };
          return Promise.resolve({ ok: true, payload: { ok: true } });
        }
        if (method === "sidebar.chats.set_picture") {
          const pic = params.picture as { kind: "initials" | "icon" | "image"; value?: string };
          rows[CHAT_A] = { ...rows[CHAT_A]!, avatarKind: pic.kind, avatarValue: pic.value ?? null };
          return Promise.resolve({ ok: true, payload: { ok: true } });
        }
        return undefined;
      },
    });

    const { container } = render(
      <GatewayContext.Provider value={gateway}>
        <ThisChatNameAndPicturePage sessionKey={CHAT_A} readOnly={false} />
      </GatewayContext.Provider>,
    );

    await waitFor(() => expect(screen.getByLabelText("Name")).toHaveValue("Alpha launch"));
    expect(screen.getByRole("button", { name: "Use automatic picture" })).toBeDisabled();

    // User types a new name (dirty), while an agent sets an icon externally (picture is clean).
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "My unsaved title" } });
    rows[CHAT_A] = { ...rows[CHAT_A]!, avatarKind: "icon", avatarValue: "lucide:brain" };
    emitOrchestration({ type: "session_index.updated", entityId: CHAT_A });

    await waitFor(() => expect(screen.getByRole("button", { name: "Use automatic picture" })).toBeEnabled());
    expect(container.querySelector("[data-entry-picture='icon']")).not.toBeNull();
    // Dirty name is preserved.
    expect(screen.getByLabelText("Name")).toHaveValue("My unsaved title");

    // Save in place, then edit again cleanly.
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByRole("button", { name: "Save" })).toBeDisabled());

    fireEvent.click(screen.getByRole("button", { name: "Use automatic picture" }));
    expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(2));
    expect(request).toHaveBeenCalledWith("sidebar.chats.set_picture", {
      sessionKey: CHAT_A,
      picture: { kind: "initials" },
    });
  });

  it("keeps the loaded row and typed name when a refresh read rejects, then takes a succeeding read on reconnect", async () => {
    const rows: Record<string, { title: string | null; agentId: string; avatarKind?: "initials" | "icon" | "image"; avatarValue?: string | null }> = {
      [CHAT_A]: { title: "Alpha launch", agentId: "marlow" },
    };
    let failRead = false;
    const { gateway, request, setStatus } = makeGateway(rows, {
      onRequest: (method) => {
        if (method === "sidebar.chats.get" && failRead) {
          return Promise.resolve({ ok: false, error: { message: "disconnected" } });
        }
        return undefined;
      },
    });
    const readCount = () => request.mock.calls.filter(([m]) => m === "sidebar.chats.get").length;

    const { container } = render(
      <GatewayContext.Provider value={gateway}>
        <ThisChatNameAndPicturePage sessionKey={CHAT_A} readOnly={false} />
      </GatewayContext.Provider>,
    );

    await waitFor(() => expect(screen.getByLabelText("Name")).toHaveValue("Alpha launch"));
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Still typing this" } });

    // A later refresh fails after session_index.updated: editor stays mounted with the typed name intact.
    failRead = true;
    emitOrchestration({ type: "session_index.updated", entityId: CHAT_A });
    await waitFor(() => expect(readCount()).toBe(2));
    await act(async () => {});
    expect(screen.queryByText(/could not be loaded/i)).toBeNull();
    expect(screen.getByLabelText("Name")).toHaveValue("Still typing this");
    expect(readCount()).toBe(2);

    // Reconnect retries the failed refresh and applies the updated picture without touching the typed name.
    failRead = false;
    rows[CHAT_A] = { ...rows[CHAT_A]!, avatarKind: "icon", avatarValue: "lucide:brain" };
    setStatus("disconnected");
    setStatus("connected");
    await waitFor(() => expect(container.querySelector("[data-entry-picture='icon']")).not.toBeNull());
    expect(readCount()).toBe(3);
    expect(screen.getByLabelText("Name")).toHaveValue("Still typing this");
  });

  it("closes only the crop dialog on Escape and phone Back over Chat settings, keeping the draft and returning focus", async () => {
    const prevCreate = Object.getOwnPropertyDescriptor(URL, "createObjectURL");
    const prevRevoke = Object.getOwnPropertyDescriptor(URL, "revokeObjectURL");
    Object.defineProperty(URL, "createObjectURL", { configurable: true, writable: true, value: vi.fn(() => "blob:crop-1") });
    Object.defineProperty(URL, "revokeObjectURL", { configurable: true, writable: true, value: vi.fn() });
    try {
      const { gateway } = makeGateway({
        [CHAT_A]: { title: "Weekly launch review", agentId: "marlow" },
      });

      // Desktop Escape over ChatSettingsDialog.
      render(
        <MemoryRouter
          initialEntries={[`/chat/${CHAT_A.split(":").join("/")}?settings=name-and-picture/edit`]}
          future={{ v7_relativeSplatPath: true, v7_startTransition: true }}
        >
          <GatewayContext.Provider value={gateway}>
            <ChatSettingsButton sessionKey={CHAT_A} />
          </GatewayContext.Provider>
        </MemoryRouter>,
      );

      await waitFor(() => expect(screen.getByLabelText("Name")).toHaveValue("Weekly launch review"));
      fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Draft before crop" } });
      fireEvent.mouseDown(screen.getByRole("tab", { name: "Image" }), { button: 0, ctrlKey: false });
      const chooseBtn = screen.getByRole("button", { name: "Choose image" });

      fireEvent.change(screen.getByLabelText("Upload image"), {
        target: { files: [new File(["x"], "pic.png", { type: "image/png" })] },
      });
      await screen.findByRole("dialog", { name: "Adjust image" });

      fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "Adjust image" })).toBeNull());
      expect(screen.getByRole("dialog", { name: "Chat settings" })).toBeInTheDocument();
      expect(screen.getByLabelText("Name")).toHaveValue("Draft before crop");
      await waitFor(() => expect(document.activeElement).toBe(chooseBtn));
      cleanup();

      // Phone Back closes only the crop dialog and keeps Chat settings open with its draft.
      phone.on = true;
      render(
        <MemoryRouter
          initialEntries={[`/chat/${CHAT_A.split(":").join("/")}?settings=name-and-picture/edit`]}
          future={{ v7_relativeSplatPath: true, v7_startTransition: true }}
        >
          <GatewayContext.Provider value={gateway}>
            <ChatSettingsButton sessionKey={CHAT_A} />
          </GatewayContext.Provider>
        </MemoryRouter>,
      );

      await waitFor(() => expect(screen.getByLabelText("Name")).toHaveValue("Weekly launch review"));
      fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Phone draft" } });
      fireEvent.mouseDown(screen.getByRole("tab", { name: "Image" }), { button: 0, ctrlKey: false });
      const phoneChooseBtn = screen.getByRole("button", { name: "Choose image" });

      fireEvent.change(screen.getByLabelText("Upload image"), {
        target: { files: [new File(["x"], "pic.png", { type: "image/png" })] },
      });
      await screen.findByRole("dialog", { name: "Adjust image" });
      expect(onLayerEntry()).toBe(true);

      window.history.back();
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "Adjust image" })).toBeNull());
      expect(screen.getByRole("dialog", { name: "Chat settings" })).toBeInTheDocument();
      expect(screen.getByLabelText("Name")).toHaveValue("Phone draft");
      await waitFor(() => expect(document.activeElement).toBe(phoneChooseBtn));
    } finally {
      if (prevCreate) Object.defineProperty(URL, "createObjectURL", prevCreate);
      else Reflect.deleteProperty(URL, "createObjectURL");
      if (prevRevoke) Object.defineProperty(URL, "revokeObjectURL", prevRevoke);
      else Reflect.deleteProperty(URL, "revokeObjectURL");
    }
  });

  it("offers Name and picture last under This chat only when chat.avatar.initials is advertised, and gear still opens Compaction", async () => {
    // Step-1-only runtime: no chat.avatar.initials -> item not offered.
    const step1 = makeGateway({}, { capabilities: ["avatar.initials"] });
    render(
      <MemoryRouter initialEntries={[`/chat/${CHAT_A.split(":").join("/")}`]} future={{ v7_relativeSplatPath: true, v7_startTransition: true }}>
        <GatewayContext.Provider value={step1.gateway}>
          <ChatSettingsButton sessionKey={CHAT_A} />
        </GatewayContext.Provider>
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Chat settings" }));
    const dialog1 = await screen.findByRole("dialog", { name: "Chat settings" });
    expect(within(dialog1).queryByRole("tab", { name: "Name and picture" })).toBeNull();
    cleanup();

    // Step-2 runtime: Name and picture appears last under This chat, and Compaction is still selected first.
    const step2 = makeGateway({}, { capabilities: ["avatar.initials", "chat.avatar.initials"] });
    render(
      <MemoryRouter initialEntries={[`/chat/${CHAT_A.split(":").join("/")}`]} future={{ v7_relativeSplatPath: true, v7_startTransition: true }}>
        <GatewayContext.Provider value={step2.gateway}>
          <ChatSettingsButton sessionKey={CHAT_A} />
        </GatewayContext.Provider>
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Chat settings" }));
    const dialog2 = await screen.findByRole("dialog", { name: "Chat settings" });
    const thisChatItems = within(dialog2.querySelector("[data-chat-settings-area-items='chat']")!).getAllByRole("tab");
    expect(thisChatItems.map((tab) => tab.textContent)).toEqual([
      "Compaction",
      "Account pool",
      "Pinned items",
      "Messages",
      "Organisation",
      "Name and picture",
    ]);
    expect(thisChatItems[0]).toHaveAttribute("aria-selected", "true");
  });
});
