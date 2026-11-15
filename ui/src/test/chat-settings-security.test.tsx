/** @vitest-environment jsdom */

// Chat settings › All chats › Security (Frank, 2026-11-15: "in the modal you can have a setting for the current agent",
// "Display/Messages/Security", and "instead of a switch on that modal, let's just put a dividing line --global
// settings--"). The chat's agent's permission level, on the agent page's own control and storage, with Use global
// default so it can follow the default again; then the Global settings line, and under it the default for all agents,
// which asks first, naming who follows the default and changes and who keeps a level of their own, sets the default
// alone and writes nothing on Cancel; and the warning before sending a key, which moved here from Messages.

import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type RosterAgent = { id: string; name: string; sandbox?: boolean; executionKind?: "embedded" | "a2a"; sessions: { count: number } };

const roster = vi.hoisted(() => ({ agents: [] as RosterAgent[] }));

vi.mock("@/monitors/hooks", () => ({
  useAgentsMonitor: () => ({ data: { defaultId: "main", mainKey: "agent:main:main", agents: roster.agents }, loading: false, error: null }),
  useAgentTools: () => ({ state: null, loading: false, error: null, refetch: async () => {} }),
  setAgentTools: vi.fn(async () => ({})),
}));

import { GatewayContext } from "@/gateway/store";
import type { GatewayClient } from "@/gateway/client";
import type { ExecApprovalsFile } from "@/gateway/execPermissions";
import AllChatsSecurityPage from "@/components/chat-settings/all-chats/AllChatsSecurityPage";
import { resetAgentPermissionsCache } from "@/components/permissions/useAgentPermissions";
import { useApiKeyExposureWarning } from "@/hooks/useApiKeyExposureWarning";
import { API_KEY_WARNING_DISABLED_STORAGE_KEY } from "@/lib/api-key-exposure";
import { PERMISSION_MODE_DESCRIPTIONS } from "@/lib/permissionModes";

const MAI: RosterAgent = { id: "main", name: "Mai", executionKind: "embedded", sessions: { count: 0 } };
const NOVA: RosterAgent = { id: "nova", name: "Nova", executionKind: "embedded", sessions: { count: 0 } };
const REX: RosterAgent = { id: "rex", name: "Rex", executionKind: "embedded", sessions: { count: 0 } };
const SCOUT: RosterAgent = { id: "scout", name: "Scout", sandbox: true, executionKind: "embedded", sessions: { count: 0 } };
const REMOTE: RosterAgent = { id: "far", name: "Far", executionKind: "a2a", sessions: { count: 0 } };

/** The site on Most things; Nova on its own Conservative, Rex on its own Everything with a program blocked. */
const FILE: ExecApprovalsFile = {
  version: 1,
  defaults: { mode: "most-things" },
  agents: {
    nova: { mode: "conservative" },
    rex: { mode: "everything", allowlist: [{ pattern: "ssh", blocked: true }] },
    scout: { allowlist: [{ pattern: "curl" }] },
  },
};

function fakeGateway(initial: ExecApprovalsFile) {
  const store = { file: structuredClone(initial), hash: "hash-1", writes: 1 };
  const request = vi.fn(async (method: string, params: Record<string, unknown> = {}) => {
    if (method === "exec.approvals.get") {
      return { ok: true, payload: { path: "/state/exec-approvals.json", exists: true, hash: store.hash, file: structuredClone(store.file) } };
    }
    if (method === "exec.approvals.set") {
      store.file = structuredClone(params.file as ExecApprovalsFile);
      store.writes += 1;
      store.hash = `hash-${store.writes}`;
      return { ok: true, payload: { path: "/state/exec-approvals.json", exists: true, hash: store.hash, file: structuredClone(store.file) } };
    }
    return { ok: false, error: { code: "UNKNOWN", message: `unexpected ${method}` } };
  });
  const client = { status: "connected", request, onStatus: () => () => {}, on: () => () => {} };
  const sets = () => request.mock.calls.filter(([method]) => method === "exec.approvals.set").map(([, params]) => params as { file: ExecApprovalsFile });
  return { client: client as unknown as GatewayClient, store, sets };
}

function renderPage(sessionKey: string | null = "agent:main:chat-2", file: ExecApprovalsFile = FILE, agentId?: string) {
  const gateway = fakeGateway(file);
  render(
    <MemoryRouter>
      <GatewayContext.Provider value={gateway.client}>
        <AllChatsSecurityPage sessionKey={sessionKey} readOnly={false} agentId={agentId} />
      </GatewayContext.Provider>
    </MemoryRouter>,
  );
  return gateway;
}

const levels = () => screen.findByRole("radiogroup", { name: "Permissions for Mai" });
const level = async (name: string) => within(await levels()).getByRole("radio", { name: new RegExp(`^${name}`) });
const defaults = () => screen.findByRole("radiogroup", { name: "Default for all agents" });
const defaultLevel = async (name: string) => within(await defaults()).getByRole("radio", { name: new RegExp(`^${name}`) });

beforeEach(() => {
  resetAgentPermissionsCache();
  window.localStorage.clear();
  roster.agents = [MAI, NOVA, REX, SCOUT, REMOTE];
});

afterEach(() => cleanup());

describe("Permissions for the chat's agent", () => {
  it("is titled with the agent's name, says it covers all its chats, and gives each level its one line", async () => {
    renderPage();
    expect(screen.getByRole("heading", { name: "Permissions for Mai" })).toBeInTheDocument();
    expect(screen.getByText(/It applies to all of Mai's chats\./)).toBeInTheDocument();
    const radios = within(await levels()).getAllByRole("radio");
    expect(radios.map((radio) => radio.getAttribute("data-mode"))).toEqual(["default", "conservative", "most-things", "everything"]);
    for (const radio of radios.slice(1)) {
      const mode = radio.getAttribute("data-mode") as keyof typeof PERMISSION_MODE_DESCRIPTIONS;
      expect(radio.querySelector("[data-mode-description]")).toHaveTextContent(PERMISSION_MODE_DESCRIPTIONS[mode]);
    }
  });

  it("shows an agent with no level of its own on Use global default, naming the default in effect", async () => {
    renderPage();
    const follow = await level("Use global default");
    expect(follow).toHaveAttribute("aria-checked", "true");
    expect(follow).toHaveTextContent("Follows the default for all agents, now Most things.");
    expect(await level("Most things")).toHaveAttribute("aria-checked", "false");
    expect(screen.getByText(/Mai runs under the default for all agents, Most things\./)).toBeInTheDocument();
    // No switch any more: the default for all agents is its own control under the line.
    expect(screen.queryByRole("switch", { name: "Set for all agents" })).toBeNull();
  });

  it("is, on the new chat page with no chat yet, for the agent the next chat starts with", async () => {
    renderPage(null, FILE, "nova");
    const tiles = await screen.findByRole("radiogroup", { name: "Permissions for Nova" });
    expect(within(tiles).getByRole("radio", { name: /^Conservative/ })).toHaveAttribute("aria-checked", "true");
    expect(within(tiles).getByRole("radio", { name: /^Use global default/ })).toHaveAttribute("aria-checked", "false");
  });

  it("gives the chat's agent its own level at once, with no question, and touches no other agent or the default", async () => {
    const gateway = renderPage();
    fireEvent.click(await level("Everything"));

    await waitFor(() => expect(gateway.sets()).toHaveLength(1));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(gateway.store.file.agents?.main?.mode).toBe("everything");
    expect(gateway.store.file.defaults?.mode).toBe("most-things");
    expect(gateway.store.file.agents?.nova?.mode).toBe("conservative");
    await waitFor(async () => expect(await level("Everything")).toHaveAttribute("aria-checked", "true"));
    expect(await level("Use global default")).toHaveAttribute("aria-checked", "false");
  });

  it("goes back to following the default with Use global default, dropping only its own level", async () => {
    const gateway = renderPage(null, FILE, "rex");
    const tiles = await screen.findByRole("radiogroup", { name: "Permissions for Rex" });
    fireEvent.click(within(tiles).getByRole("radio", { name: /^Use global default/ }));

    await waitFor(() => expect(gateway.sets()).toHaveLength(1));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    // Its blocked program stays; the default is unchanged.
    expect(gateway.store.file.agents?.rex).toEqual({ allowlist: [{ pattern: "ssh", blocked: true }] });
    expect(gateway.store.file.defaults?.mode).toBe("most-things");
    await waitFor(() => expect(within(tiles).getByRole("radio", { name: /^Use global default/ })).toHaveAttribute("aria-checked", "true"));
  });

  it("gives an agent the levels do not govern its sentence and no control of its own, and still the default", async () => {
    renderPage("agent:scout:chat-1");
    expect(screen.getByRole("heading", { name: "Permissions for Scout" })).toBeInTheDocument();
    expect(document.querySelector('[data-permissions-not-governed="sandboxed"]')).toHaveTextContent(/its commands run in its jail/);
    expect(screen.queryByRole("radiogroup", { name: "Permissions for Scout" })).toBeNull();
    expect(await defaults()).toBeInTheDocument();
  });
});

describe("Default for all agents, under the Global settings line", () => {
  it("stands under a Global settings line, after the agent's own part, on the site default", async () => {
    renderPage();
    await levels();
    const line = await screen.findByRole("separator", { name: "Global settings" });
    const own = screen.getByRole("heading", { name: "Permissions for Mai" });
    const heading = screen.getByRole("heading", { name: "Default for all agents" });
    expect(own.compareDocumentPosition(line) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(line.compareDocumentPosition(heading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(await defaults()).getAllByRole("radio").map((radio) => radio.getAttribute("data-mode"))).toEqual([
      "conservative",
      "most-things",
      "everything",
    ]);
    expect(await defaultLevel("Most things")).toHaveAttribute("aria-checked", "true");
  });

  it("asks first: who follows the default and changes, who keeps their own level, who is left out and why", async () => {
    const gateway = renderPage();
    fireEvent.click(await defaultLevel("Conservative"));

    const confirm = await screen.findByRole("alertdialog");
    expect(within(confirm).getByText("Make Conservative the default for all agents?")).toBeInTheDocument();
    // Mai follows the default and changes; Nova and Rex keep their own.
    expect(confirm).toHaveTextContent(
      "Conservative: asks before every program it has not been allowed. 1 agent follows the default and changes to it (Mai), and agents made later start on it.",
    );
    expect(confirm.querySelector("[data-default-mode-keeping]")).toHaveTextContent(
      "Keep their own level: Nova (Conservative), Rex (Everything).",
    );
    expect(confirm.querySelector("[data-default-mode-skipped]")).toHaveTextContent(
      "Left as they are: Scout (sandboxed, its commands run in its jail), Far (shared, its permissions are set where it runs).",
    );
    expect(confirm.querySelector("[data-default-mode-everything-warning]")).toBeNull();

    fireEvent.click(within(confirm).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(gateway.sets()).toHaveLength(0);
    expect(await defaultLevel("Most things")).toHaveAttribute("aria-checked", "true");
  });

  it("confirmed, sets the site default alone: agents with their own level keep it", async () => {
    const gateway = renderPage();
    fireEvent.click(await defaultLevel("Conservative"));
    fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Make Conservative the default" }));

    await waitFor(() => expect(gateway.sets()).toHaveLength(1));
    const file = gateway.store.file;
    expect(file.defaults?.mode).toBe("conservative");
    expect(file.agents?.nova?.mode).toBe("conservative");
    expect(file.agents?.rex).toEqual({ mode: "everything", allowlist: [{ pattern: "ssh", blocked: true }] });
    expect(file.agents?.scout).toEqual({ allowlist: [{ pattern: "curl" }] });
    // Mai follows the default, so its Use global default now names Conservative.
    await waitFor(async () => expect(await level("Use global default")).toHaveTextContent("now Conservative"));
    expect(await defaultLevel("Conservative")).toHaveAttribute("aria-checked", "true");
  });

  it("warns harder for Everything, in red, naming the agents that will run anything", async () => {
    renderPage();
    fireEvent.click(await defaultLevel("Everything"));

    const confirm = await screen.findByRole("alertdialog");
    expect(confirm.querySelector("[data-default-mode-everything-warning]")).toHaveTextContent(
      "That agent, and every agent made later, will run any command on this computer without asking you first, with no approval cards.",
    );
    expect(within(confirm).getByRole("button", { name: "Make Everything the default" })).toHaveClass("bg-destructive");
  });
});

describe("Before you send", () => {
  it("turns the warning before sending a key back on, so the next send that looks like one asks again", () => {
    window.localStorage.setItem(API_KEY_WARNING_DISABLED_STORAGE_KEY, "1");
    // The composer's hook, mounted before the change, as it is in an open chat.
    const composer = renderHook(() => useApiKeyExposureWarning());
    renderPage();
    const warn = within(screen.getByRole("region", { name: "Warn about keys" })).getByRole("switch", { name: "Warn about keys" });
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
});
