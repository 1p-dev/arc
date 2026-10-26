/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Join from a link, on the Shared with you tab (lanes/fold.md F3, F10): one
 * paste box for every kind of link. The runtime says which kind it was: a chat
 * invite opens the joined chat, a files share waits for its owner's host, and
 * a refusal stays on screen in the page's words for the runtime's code.
 */

const h = vi.hoisted(() => {
  const request = vi.fn();
  return {
    request,
    gateway: { request, on: () => () => {} },
    toastSuccess: vi.fn(),
    roster: [] as Array<Record<string, unknown>>,
  };
});

vi.mock("@/gateway/hooks", () => ({ useGateway: () => h.gateway }));
vi.mock("@/site-assist/SiteAssistContext", () => ({
  useAssistDefinition: vi.fn(),
  useAssistDefinitions: vi.fn(),
  useSiteAssist: () => ({ openWithPrompt: vi.fn(), activeDefinition: null }),
}));
vi.mock("sonner", () => ({ toast: { success: h.toastSuccess, error: vi.fn(), message: vi.fn() } }));
vi.mock("@/monitors/hooks", () => ({ useAgentList: () => h.roster }));

import { chatPathForSessionKey } from "@/lib/chat-routes";
import Connections from "@/pages/Connections";

const TAB = "/admin/agent-sharing/shared-with-you";
const CHAT_LINK = "https://theirs.example/__a2a__/join/AbCdEfGhIjKlMnOpQrStUv_-0123?agent=planner";
const FILES_LINK = "https://theirs.example/__a2a__/join/AbCdEfGhIjKlMnOpQrStUv_-0123";
const JOINED_CHAT = "agent:a2a:peer_1:planner:aa:0b9c";

let joinAnswer: Record<string, unknown>;

beforeEach(() => {
  h.request.mockReset();
  h.toastSuccess.mockReset();
  h.roster = [
    { id: "main", name: "Main", isDefault: true, executionKind: "embedded" },
    { id: "writer", name: "Writer", isDefault: false, executionKind: "embedded" },
    { id: "a2a:peer_1:planner", name: "Planner", isDefault: false, executionKind: "a2a" },
  ];
  joinAnswer = { ok: true, kind: "chat", sessionKey: JOINED_CHAT, importedAgentId: "a2a:peer_1:planner", agentName: "Planner" };
  h.request.mockImplementation(async (method: string) => {
    if (method === "shares.list") return { ok: true, payload: { ok: true, shares: [] } };
    if (method === "shares.requests.list") return { ok: true, payload: { ok: true, requests: [] } };
    if (method === "shares.join") return { ok: true, payload: joinAnswer };
    return { ok: true, payload: { publications: [], requests: [], peers: [], grants: [], imported: [] } };
  });
});

afterEach(() => {
  cleanup();
});

function Location() {
  return <span data-testid="location">{useLocation().pathname}</span>;
}

function renderTab() {
  return render(
    <MemoryRouter initialEntries={[TAB]}>
      <Connections />
      <Location />
    </MemoryRouter>,
  );
}

function joinParams(): Record<string, unknown> | undefined {
  return h.request.mock.calls.find((call) => call[0] === "shares.join")?.[1] as Record<string, unknown> | undefined;
}

async function paste(link: string) {
  renderTab();
  const join = await screen.findByRole("button", { name: "Join" });
  expect(join).toBeDisabled();
  fireEvent.change(screen.getByLabelText("Link"), { target: { value: `  ${link} ` } });
  fireEvent.click(join);
}

describe("Join from a link", () => {
  it("a chat answer opens the chat, named as this installation's roster names the agent", async () => {
    h.roster = h.roster.map((agent) => (agent.id === "a2a:peer_1:planner" ? { ...agent, name: "Their planner" } : agent));
    await paste(CHAT_LINK);
    await waitFor(() => expect(joinParams()).toEqual({ link: CHAT_LINK, agentId: "main" }));
    await waitFor(() => expect(screen.getByTestId("location").textContent).toBe(chatPathForSessionKey(JOINED_CHAT)));
    expect(h.toastSuccess).toHaveBeenCalledWith("Joined Their planner's chat.");
  });

  it("a files answer says it waits for the owner's host, with the agent picked to hold it", async () => {
    joinAnswer = { ok: true, kind: "files", share: { shareId: "s1", ownerHost: "theirs.example", state: "asked" } };
    renderTab();
    await screen.findByRole("button", { name: "Join" });
    // Only agents that run here are offered, the default first chosen.
    const picker = screen.getByLabelText("Shared files go to:") as HTMLSelectElement;
    expect([...picker.options].map((option) => option.value)).toEqual(["main", "writer"]);
    expect(picker.value).toBe("main");
    fireEvent.change(picker, { target: { value: "writer" } });
    fireEvent.change(screen.getByLabelText("Link"), { target: { value: FILES_LINK } });
    fireEvent.click(screen.getByRole("button", { name: "Join" }));
    await waitFor(() => expect(joinParams()).toEqual({ link: FILES_LINK, agentId: "writer" }));
    expect(await screen.findByText(/waiting for theirs\.example to let you in/)).toBeInTheDocument();
    expect(screen.getByTestId("location").textContent).toBe(TAB);
  });

  it("a refusal stays on screen in the runtime's words, and goes nowhere", async () => {
    joinAnswer = { ok: false, code: "join_no_grant", message: "raw words the page never draws" };
    await paste(CHAT_LINK);
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("This instance has no access to that agent, so it cannot join the chat.");
    expect(alert).not.toHaveTextContent("raw words");
    expect(screen.getByTestId("location").textContent).toBe(TAB);
  });

  it("words a link the runtime could not read", async () => {
    joinAnswer = { ok: false, code: "link_unreadable", message: "That is not a share link." };
    await paste("https://theirs.example/__a2a__/join/planner/tok_en");
    expect(await screen.findByRole("alert")).toHaveTextContent("That is not a share link.");
  });
});
