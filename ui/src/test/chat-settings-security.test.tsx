/** @vitest-environment jsdom */

// Chat settings › All chats › Security (Frank, 2026-11-15: "in the modal you can have a setting for the current agent
// (with switch to set it for all agents, with a warning/confirm)", and "Display/Messages/Security"). The chat's agent's
// permission level, on the agent page's own control and storage; Set for all agents asks first, naming how many agents
// change, what the level allows and who is left out, and writes nothing on Cancel; and the warning before sending a
// key, which moved here from Messages.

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
const forAll = () => screen.getByRole("switch", { name: "Set for all agents" });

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
    expect(radios.map((radio) => radio.getAttribute("data-mode"))).toEqual(["conservative", "most-things", "everything"]);
    for (const radio of radios) {
      const mode = radio.getAttribute("data-mode") as keyof typeof PERMISSION_MODE_DESCRIPTIONS;
      expect(radio.querySelector("[data-mode-description]")).toHaveTextContent(PERMISSION_MODE_DESCRIPTIONS[mode]);
    }
    // Mai follows the site default: its level is chosen, greyed.
    expect(await level("Most things")).toHaveAttribute("aria-checked", "true");
    expect(await level("Most things")).toHaveAttribute("data-inherited", "true");
    expect(screen.getByText(/Mai follows the site default/)).toBeInTheDocument();
    expect(forAll()).toHaveAttribute("aria-checked", "false");
  });

  it("is, on the new chat page with no chat yet, for the agent the next chat starts with", async () => {
    renderPage(null, FILE, "nova");
    const tiles = await screen.findByRole("radiogroup", { name: "Permissions for Nova" });
    expect(within(tiles).getByRole("radio", { name: /^Conservative/ })).toHaveAttribute("aria-checked", "true");
  });

  it("gives the chat's agent its own level at once, with no question, and touches no other agent", async () => {
    const gateway = renderPage();
    fireEvent.click(await level("Everything"));

    await waitFor(() => expect(gateway.sets()).toHaveLength(1));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(gateway.store.file.agents?.main?.mode).toBe("everything");
    expect(gateway.store.file.defaults?.mode).toBe("most-things");
    expect(gateway.store.file.agents?.nova?.mode).toBe("conservative");
    await waitFor(async () => expect(await level("Everything")).toHaveAttribute("data-inherited", "false"));
  });

  it("with Set for all agents, asks first: how many change and who, what the level allows, who is left out and why", async () => {
    const gateway = renderPage();
    await levels();
    fireEvent.click(forAll());
    fireEvent.click(await level("Conservative"));

    const confirm = await screen.findByRole("alertdialog");
    expect(within(confirm).getByText("Set Conservative for all agents?")).toBeInTheDocument();
    // Mai (the site's Most things) and Rex (its own Everything) change; Nova is on Conservative already.
    expect(confirm).toHaveTextContent(
      "Conservative: asks before every program it has not been allowed. 2 agents change to it (Mai and Rex), and agents made later start on it too.",
    );
    expect(confirm).toHaveTextContent("Programs blocked on an agent's Permissions page stay blocked.");
    expect(confirm.querySelector("[data-all-agents-skipped]")).toHaveTextContent(
      "Left as they are: Scout (sandboxed, its commands run in its jail), Far (shared, its permissions are set where it runs).",
    );
    expect(confirm.querySelector("[data-all-agents-everything-warning]")).toBeNull();

    fireEvent.click(within(confirm).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(gateway.sets()).toHaveLength(0);
    expect(await level("Most things")).toHaveAttribute("aria-checked", "true");
  });

  it("confirmed, makes the level the site default in one write and every agent it governs follows it", async () => {
    const gateway = renderPage();
    await levels();
    fireEvent.click(forAll());
    fireEvent.click(await level("Conservative"));
    fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Set Conservative for all" }));

    await waitFor(() => expect(gateway.sets()).toHaveLength(1));
    const file = gateway.store.file;
    expect(file.defaults?.mode).toBe("conservative");
    expect(file.agents?.nova?.mode).toBeUndefined();
    expect(file.agents?.rex).toEqual({ allowlist: [{ pattern: "ssh", blocked: true }] });
    // The sandboxed agent's record is left exactly as it was.
    expect(file.agents?.scout).toEqual({ allowlist: [{ pattern: "curl" }] });
    await waitFor(async () => expect(await level("Conservative")).toHaveAttribute("aria-checked", "true"));
  });

  it("warns harder for Everything, in red, naming how many agents will run anything", async () => {
    renderPage();
    await levels();
    fireEvent.click(forAll());
    fireEvent.click(await level("Everything"));

    const confirm = await screen.findByRole("alertdialog");
    expect(confirm.querySelector("[data-all-agents-everything-warning]")).toHaveTextContent(
      "All 3 agents will run any command on this computer without asking you first, with no approval cards.",
    );
    expect(within(confirm).getByRole("button", { name: "Set Everything for all" })).toHaveClass("bg-destructive");
  });

  it("gives an agent the levels do not govern its sentence and no control", async () => {
    renderPage("agent:scout:chat-1");
    expect(screen.getByRole("heading", { name: "Permissions for Scout" })).toBeInTheDocument();
    expect(document.querySelector('[data-permissions-not-governed="sandboxed"]')).toHaveTextContent(/its commands run in its jail/);
    expect(screen.queryByRole("radiogroup")).toBeNull();
    expect(screen.queryByRole("switch", { name: "Set for all agents" })).toBeNull();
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
