/** @vitest-environment jsdom */

// Chat settings › All chats (Frank, 2026-11-13: "two sections, all chats, this chat ... a chat settings area that has
// all the settings we have already (like compact mode for team chat, etc) - and some settings that we dont yet have
// like a font-size setting for the chat"). Display: the chat's text size (new: Small, Default, Large, kept in the
// instance's ui.prefs and on the document root), how messages between agents show (the operator's card), helper chats
// inline and the working animation (this browser). Messages: the voice messages' playback speed and the warning
// before sending a key (this browser). What the size does to a chat is measured in a browser
// (e2e/chat-text-size.spec.ts).

import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fake = vi.hoisted(() => {
  const handlers = new Map<string, (payload: unknown) => void>();
  return {
    handlers,
    prefs: {} as Record<string, unknown>,
    team: { mode: "show" as string, setMode: vi.fn(async (_mode: string) => true) },
    gateway: {
      status: "connected",
      error: null,
      request: vi.fn(),
      on: (event: string, handler: (payload: unknown) => void) => {
        handlers.set(event, handler);
        return () => handlers.delete(event);
      },
      onStatus: () => () => {},
    },
  };
});

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => fake.gateway,
  useGatewayStatus: () => ({ status: fake.gateway.status, error: null }),
}));
vi.mock("@/contexts/OperatorIdentityContext", () => ({
  useOperatorTeamChatDisplay: () => fake.team,
}));

import AllChatsDisplayPage from "@/components/chat-settings/all-chats/AllChatsDisplayPage";
import AllChatsMessagesPage from "@/components/chat-settings/all-chats/AllChatsMessagesPage";
import { ChatTextSizeSync } from "@/components/ChatTextSizeSync";
import { SubagentInlineProvider } from "@/contexts/SubagentInlineContext";
import { clearUiPrefsCache } from "@/gateway/uiPrefsCache";
import type { GatewayClient } from "@/gateway/client";
import { useApiKeyExposureWarning } from "@/hooks/useApiKeyExposureWarning";
import { API_KEY_WARNING_DISABLED_STORAGE_KEY } from "@/lib/api-key-exposure";
import { AUDIO_PLAYBACK_RATE_STORAGE_KEY, subscribeAudioPlaybackRate } from "@/lib/audio-playback-rate";
import {
  CHAT_TEXT_SIZE_STORAGE_KEY,
  CHAT_TEXT_SIZE_UNSENT_KEY,
  getChatTextSize,
  readChatTextSize,
  showChatTextSize,
} from "@/lib/chat-text-size";

const KEY = "agent:main:thread-1";
const root = () => document.documentElement;
const prefsWrites = () =>
  fake.gateway.request.mock.calls.filter(([method]) => method === "ui.prefs.set").map(([, params]) => params.prefs);

beforeEach(() => {
  window.localStorage.clear();
  clearUiPrefsCache(fake.gateway as unknown as GatewayClient);
  showChatTextSize("default");
  fake.prefs = {};
  fake.team.mode = "show";
  fake.team.setMode.mockReset();
  fake.team.setMode.mockImplementation(async () => true);
  fake.gateway.request.mockReset();
  fake.gateway.request.mockImplementation(async (method: string) => {
    if (method === "ui.prefs.get") return { ok: true, payload: { prefs: fake.prefs } };
    return { ok: true, payload: {} };
  });
});

afterEach(() => {
  cleanup();
  showChatTextSize("default");
});

function renderDisplay() {
  return render(
    <SubagentInlineProvider>
      <AllChatsDisplayPage sessionKey={KEY} readOnly={false} />
    </SubagentInlineProvider>,
  );
}

const region = (name: string) => screen.getByRole("region", { name });

describe("All chats › Display", () => {
  it("offers the text size as Small, Default and Large, Default chosen, with a sample at the size", () => {
    renderDisplay();
    const size = within(region("Text size"));
    expect(size.getAllByRole("radio").map((choice) => choice.textContent)).toEqual(["Small", "Default", "Large"]);
    expect(size.getByRole("radio", { name: "Default" })).toHaveAttribute("aria-checked", "true");
    expect(region("Text size").querySelector("[data-chat-text-sample] .prose")).toBeInTheDocument();
    expect(root()).not.toHaveAttribute("data-chat-text");
  });

  it("puts a size on the page at once, remembers it in this browser and keeps it on the instance", () => {
    renderDisplay();
    fireEvent.click(within(region("Text size")).getByRole("radio", { name: "Large" }));
    expect(root()).toHaveAttribute("data-chat-text", "large");
    expect(window.localStorage.getItem(CHAT_TEXT_SIZE_STORAGE_KEY)).toBe("large");
    expect(prefsWrites()).toEqual([{ "chat.textSize": "large" }]);

    fireEvent.click(within(region("Text size")).getByRole("radio", { name: "Small" }));
    expect(root()).toHaveAttribute("data-chat-text", "small");

    // Default is the thread as it always was: no mark on the page and nothing in this browser, but kept on the
    // instance as a choice, so a browser that chose another size offline does not take it back.
    fireEvent.click(within(region("Text size")).getByRole("radio", { name: "Default" }));
    expect(root()).not.toHaveAttribute("data-chat-text");
    expect(window.localStorage.getItem(CHAT_TEXT_SIZE_STORAGE_KEY)).toBeNull();
    expect(prefsWrites().at(-1)).toEqual({ "chat.textSize": "default" });
  });

  it("keeps a size the instance did not take as unsent, and forgets it once the instance takes one", async () => {
    fake.gateway.request.mockImplementation(async (method: string) =>
      method === "ui.prefs.set" ? Promise.reject(new Error("Not connected")) : { ok: true, payload: { prefs: {} } },
    );
    renderDisplay();
    fireEvent.click(within(region("Text size")).getByRole("radio", { name: "Large" }));
    await waitFor(() => expect(prefsWrites()).toEqual([{ "chat.textSize": "large" }]));
    expect(window.localStorage.getItem(CHAT_TEXT_SIZE_UNSENT_KEY)).toBe("large");

    fake.gateway.request.mockImplementation(async () => ({ ok: true, payload: {} }));
    fireEvent.click(within(region("Text size")).getByRole("radio", { name: "Small" }));
    await waitFor(() => expect(window.localStorage.getItem(CHAT_TEXT_SIZE_UNSENT_KEY)).toBeNull());
  });

  it("sets how messages between agents show, the operator's one setting, and says when it could not", async () => {
    fake.team.mode = "compact";
    renderDisplay();
    const team = within(region("Messages between agents"));
    expect(team.getAllByRole("radio").map((choice) => choice.textContent)).toEqual(["Show", "Compact", "Hide"]);
    expect(team.getByRole("radio", { name: "Compact" })).toHaveAttribute("aria-checked", "true");

    fireEvent.click(team.getByRole("radio", { name: "Hide" }));
    expect(fake.team.setMode).toHaveBeenCalledWith("hide");
    expect(team.queryByRole("alert")).toBeNull();

    fake.team.setMode.mockImplementation(async () => false);
    fireEvent.click(team.getByRole("radio", { name: "Show" }));
    expect(await team.findByRole("alert")).toHaveTextContent("That could not be changed. Try again.");
  });

  it("shows helper chats inline or not, in this browser, as the actions menu's item does", () => {
    renderDisplay();
    const helpers = within(region("Helper chats")).getByRole("switch", { name: "Helper chats" });
    expect(helpers).toHaveAttribute("aria-checked", "false");
    fireEvent.click(helpers);
    expect(helpers).toHaveAttribute("aria-checked", "true");
    expect(window.localStorage.getItem("player-one.ui.subagent-inline")).toBe("true");
  });

  it("turns the working animation on and off in this browser", () => {
    renderDisplay();
    const animation = within(region("Working animation")).getByRole("switch", { name: "Working animation" });
    expect(animation).toHaveAttribute("aria-checked", "true");
    fireEvent.click(animation);
    expect(animation).toHaveAttribute("aria-checked", "false");
  });
});

describe("All chats › Messages", () => {
  it("sets the voice messages' playback speed from the player's speeds, and the clips already loaded hear it", () => {
    window.localStorage.setItem(AUDIO_PLAYBACK_RATE_STORAGE_KEY, "1.25");
    const heard: number[] = [];
    const stop = subscribeAudioPlaybackRate((rate) => heard.push(rate));
    render(<AllChatsMessagesPage sessionKey={KEY} readOnly={false} />);
    const speed = within(region("Playback speed"));
    expect(speed.getAllByRole("radio").map((choice) => choice.textContent)).toEqual(["0.5×", "0.75×", "1×", "1.25×", "1.5×", "2×"]);
    expect(speed.getByRole("radio", { name: "1.25×" })).toHaveAttribute("aria-checked", "true");

    fireEvent.click(speed.getByRole("radio", { name: "2×" }));
    expect(window.localStorage.getItem(AUDIO_PLAYBACK_RATE_STORAGE_KEY)).toBe("2");
    expect(heard).toEqual([2]);
    expect(speed.getByRole("radio", { name: "2×" })).toHaveAttribute("aria-checked", "true");
    stop();
  });

  it("turns the warning before sending a key back on, so the next send that looks like one asks again", () => {
    window.localStorage.setItem(API_KEY_WARNING_DISABLED_STORAGE_KEY, "1");
    // The composer's hook, mounted before the change, as it is in an open chat.
    const composer = renderHook(() => useApiKeyExposureWarning());
    render(<AllChatsMessagesPage sessionKey={KEY} readOnly={false} />);
    const warn = within(region("Warn about keys")).getByRole("switch", { name: "Warn about keys" });
    expect(warn).toHaveAttribute("aria-checked", "false");

    fireEvent.click(warn);
    expect(warn).toHaveAttribute("aria-checked", "true");
    expect(window.localStorage.getItem(API_KEY_WARNING_DISABLED_STORAGE_KEY)).toBeNull();

    const send = vi.fn();
    // Built in pieces, as the exposure test builds its keys, so no key-shaped literal sits in the source.
    const keyish = `${["api", "key"].join("_")} = ${"r4nd0mvalue".repeat(4)}`;
    act(() => composer.result.current.requestSend(keyish, send));
    expect(send).not.toHaveBeenCalled();
    expect(composer.result.current.open).toBe(true);
  });

  it("points to the voice options for recording and the voice an agent answers in", () => {
    render(<AllChatsMessagesPage sessionKey={KEY} readOnly={false} />);
    expect(screen.getByText(/the voice options beside the chat input/)).toBeInTheDocument();
  });
});

describe("the chat's text size on the instance", () => {
  it("reads any stored value as a size, the default for anything else", () => {
    expect(readChatTextSize("large")).toBe("large");
    expect(readChatTextSize("huge")).toBe("default");
    expect(readChatTextSize(null)).toBe("default");
    expect(readChatTextSize(3)).toBe("default");
  });

  it("takes the instance's size once connected, so a browser that never chose one follows the operator", async () => {
    fake.prefs = { "chat.textSize": "small" };
    render(<ChatTextSizeSync />);
    await waitFor(() => expect(root()).toHaveAttribute("data-chat-text", "small"));
    expect(getChatTextSize()).toBe("small");
    expect(window.localStorage.getItem(CHAT_TEXT_SIZE_STORAGE_KEY)).toBe("small");
  });

  it("sends a size this browser chose that the instance never took, instead of taking the instance's older one", async () => {
    fake.prefs = { "chat.textSize": "small" };
    showChatTextSize("large");
    window.localStorage.setItem(CHAT_TEXT_SIZE_UNSENT_KEY, "large");
    render(<ChatTextSizeSync />);
    await waitFor(() => expect(prefsWrites()).toEqual([{ "chat.textSize": "large" }]));
    await waitFor(() => expect(window.localStorage.getItem(CHAT_TEXT_SIZE_UNSENT_KEY)).toBeNull());
    expect(getChatTextSize()).toBe("large");
    expect(fake.gateway.request).not.toHaveBeenCalledWith("ui.prefs.get", {});
  });

  it("leaves this browser's size as it is when the instance holds no choice", async () => {
    showChatTextSize("large");
    render(<ChatTextSizeSync />);
    await waitFor(() => expect(fake.gateway.request).toHaveBeenCalledWith("ui.prefs.get", {}));
    await act(async () => {});
    expect(getChatTextSize()).toBe("large");
    expect(prefsWrites()).toEqual([]);
  });

  it("follows Default kept on the instance over this browser's own size", async () => {
    fake.prefs = { "chat.textSize": "default" };
    showChatTextSize("large");
    render(<ChatTextSizeSync />);
    await waitFor(() => expect(root()).not.toHaveAttribute("data-chat-text"));
    expect(window.localStorage.getItem(CHAT_TEXT_SIZE_STORAGE_KEY)).toBeNull();
    expect(prefsWrites()).toEqual([]);
  });

  it("adopts another tab's or device's change, and not this tab's own echo", async () => {
    render(<ChatTextSizeSync />);
    await waitFor(() => expect(fake.gateway.request).toHaveBeenCalledWith("ui.prefs.get", {}));
    const updated = fake.handlers.get("ui.prefs.updated");
    act(() => updated?.({ prefs: { "chat.textSize": "large" }, sourceId: "another-tab" }));
    expect(root()).toHaveAttribute("data-chat-text", "large");
    act(() => updated?.({ prefs: { "chat.textSize": null }, sourceId: "another-tab" }));
    expect(root()).not.toHaveAttribute("data-chat-text");
    // Another key's change leaves the size alone.
    act(() => updated?.({ prefs: { "shell.corner": { items: [] } }, sourceId: "another-tab" }));
    expect(getChatTextSize()).toBe("default");
  });

  it("keeps a size chosen while the instance's is still being read", async () => {
    let answer: (value: unknown) => void = () => {};
    fake.gateway.request.mockImplementation((method: string) =>
      method === "ui.prefs.get" ? new Promise((resolve) => (answer = resolve)) : Promise.resolve({ ok: true, payload: {} }),
    );
    render(<ChatTextSizeSync />);
    act(() => showChatTextSize("large"));
    await act(async () => answer({ ok: true, payload: { prefs: { "chat.textSize": "small" } } }));
    expect(getChatTextSize()).toBe("large");
  });
});
