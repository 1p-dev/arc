/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The Permissions tab (private-repo/1p/plans/exec-approvals/sections/01-the-modes.md,
// section 5): one mode control, one sentence, one list, and the site default.
// Everything it saves goes through exec.approvals.set with the hash it read.

const tools = vi.hoisted(() => ({
  state: null as null | Record<string, unknown>,
  setAgentTools: vi.fn(async () => ({})),
  refetch: vi.fn(async () => {}),
}));

vi.mock("@/monitors/hooks", () => ({
  useAgentList: () => [],
  useAgentTools: (agentId: string) => ({
    state: agentId ? tools.state : null,
    loading: false,
    error: null,
    refetch: tools.refetch,
  }),
  setAgentTools: tools.setAgentTools,
}));

import { GatewayContext } from "@/gateway/store";
import type { GatewayClient } from "@/gateway/client";
import type { ExecApprovalsFile } from "@/gateway/execPermissions";
import { AgentPermissionsTab } from "@/components/permissions/AgentPermissionsTab";
import { resetAgentPermissionsCache, useAgentPermissions } from "@/components/permissions/useAgentPermissions";
import { agentPermissionSurface } from "@/lib/agent-detail-policy";
import { PERMISSION_MODE_TONES } from "@/components/permissions/PermissionModeBadge";
import { EVERYDAY_PROGRAMS, PERMISSION_MODE_DESCRIPTIONS, permissionTabPath, type PermissionMode } from "@/lib/permissionModes";
import { ADVANCED_SUB_TABS, advancedSubTabFromPath, advancedSubTabPath } from "@/pages/agents/agent-advanced-tabs";
import {
  RESERVED_SETTINGS_SECTIONS,
  SETTINGS_SUB_TABS,
  settingsSubTabFromPath,
  settingsSubTabPath,
} from "@/pages/agents/agent-settings-tabs";
import { agentPageLocation } from "@/pages/agents/agent-page-subtabs";

type Agent = { id: string; name?: string; sandbox?: boolean; executionKind?: "embedded" | "a2a" };

const NOVA: Agent = { id: "nova", name: "Nova", executionKind: "embedded" };
const STALE = "exec approvals changed since last load; re-run exec.approvals.get and retry";

function fakeGateway(initial: ExecApprovalsFile) {
  const store = { file: structuredClone(initial), hash: "hash-1", writes: 1 };
  const request = vi.fn(async (method: string, params: Record<string, unknown> = {}) => {
    if (method === "exec.approvals.get") {
      return { type: "res", id: "1", ok: true, payload: { path: "/state/exec-approvals.json", exists: true, hash: store.hash, file: structuredClone(store.file) } };
    }
    if (method === "exec.approvals.set") {
      if (params.baseHash !== store.hash) {
        return { type: "res", id: "1", ok: false, error: { code: "INVALID_REQUEST", message: STALE } };
      }
      store.file = structuredClone(params.file as ExecApprovalsFile);
      store.writes += 1;
      store.hash = `hash-${store.writes}`;
      return { type: "res", id: "1", ok: true, payload: { path: "/state/exec-approvals.json", exists: true, hash: store.hash, file: structuredClone(store.file) } };
    }
    return { type: "res", id: "1", ok: false, error: { code: "UNKNOWN", message: `unexpected ${method}` } };
  });
  const client = { status: "connected", request, onStatus: () => () => {}, on: () => () => {} };
  /** Another writer (a card answered Always) changes the file under the tab. */
  const externalWrite = (file: ExecApprovalsFile) => {
    store.file = structuredClone(file);
    store.writes += 1;
    store.hash = `hash-${store.writes}`;
  };
  const sets = () => request.mock.calls.filter(([method]) => method === "exec.approvals.set").map(([, params]) => params as { file: ExecApprovalsFile; baseHash: string });
  return { client: client as unknown as GatewayClient, request, store, externalWrite, sets };
}

const openTools = vi.fn();

function Harness({ agent, agents }: { agent: Agent; agents?: Agent[] }) {
  const permissions = useAgentPermissions(agent.id, agentPermissionSurface(agent) === "modes");
  return <AgentPermissionsTab agent={agent} permissions={permissions} agents={agents ?? [agent]} onOpenTools={openTools} />;
}

function renderTab(file: ExecApprovalsFile, agent: Agent = NOVA, agents?: Agent[]) {
  const gateway = fakeGateway(file);
  render(
    <MemoryRouter>
      <GatewayContext.Provider value={gateway.client}>
        <Harness agent={agent} agents={agents} />
      </GatewayContext.Provider>
    </MemoryRouter>,
  );
  return gateway;
}

function siteDefault(mode: PermissionMode, agents: ExecApprovalsFile["agents"] = {}): ExecApprovalsFile {
  return { version: 1, defaults: { mode }, agents };
}

async function modeControl() {
  return screen.findByRole("radiogroup", { name: "What Nova can run" });
}

beforeEach(() => {
  resetAgentPermissionsCache();
  tools.state = null;
  tools.setAgentTools.mockClear();
  tools.refetch.mockClear();
  openTools.mockClear();
});

afterEach(() => cleanup());

describe("the mode control", () => {
  it("shows the site default greyed while the agent has no setting of its own", async () => {
    renderTab(siteDefault("most-things"));
    const control = await modeControl();
    const radios = within(control).getAllByRole("radio");
    expect(radios.map((radio) => radio.textContent)).toEqual(["Conservative", "Most things", "Everything"]);
    expect(within(control).getByRole("radio", { name: "Most things" })).toHaveAttribute("aria-checked", "true");
    expect(within(control).getByRole("radio", { name: "Most things" })).toHaveAttribute("data-inherited", "true");
    expect(screen.getByText(/Uses the site default/)).toBeInTheDocument();
    expect(screen.getByRole("switch", { name: "Own setting" })).toHaveAttribute("aria-checked", "false");
    expect(screen.getByText(PERMISSION_MODE_DESCRIPTIONS["most-things"])).toBeInTheDocument();
    expect(within(control).queryByRole("radio", { name: /Custom/ })).toBeNull();
  });

  it.each(["conservative", "most-things", "everything"] as const)(
    "draws %s with its icon, its colour and its one line",
    async (mode) => {
      renderTab(siteDefault("most-things", { nova: { mode } }));
      const control = await modeControl();
      const selected = within(control).getByRole("radio", { checked: true });
      expect(selected).toHaveAttribute("data-mode", mode);
      expect(selected).toHaveAttribute("data-inherited", "false");
      expect(selected.querySelector(`[data-permission-mode-icon="${mode}"]`)).not.toBeNull();
      // The chosen tile wears its mode's ring and tint, so how much the agent
      // may do reads at a glance; the others stay flat.
      expect(selected.className).toContain(PERMISSION_MODE_TONES[mode].selected);
      for (const other of within(control).getAllByRole("radio").filter((radio) => radio !== selected)) {
        expect(other.className).not.toMatch(/color-mix/);
      }
      expect(screen.getByText(PERMISSION_MODE_DESCRIPTIONS[mode])).toBeInTheDocument();
      expect(screen.getByRole("switch", { name: "Own setting" })).toHaveAttribute("aria-checked", "true");
    },
  );

  it("lists the everyday tools behind one collapsed line under Most things only", async () => {
    renderTab(siteDefault("most-things"));
    const line = await screen.findByRole("button", { name: `Everyday tools (${EVERYDAY_PROGRAMS.length})` });
    expect(line).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(line);
    expect(line).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("ffprobe")).toBeInTheDocument();
    cleanup();
    resetAgentPermissionsCache();
    renderTab(siteDefault("conservative"));
    await modeControl();
    expect(screen.queryByRole("button", { name: /Everyday tools/ })).toBeNull();
  });

  it("choosing a mode while following the site default gives the agent its own, saved with the hash it read", async () => {
    const gateway = renderTab(siteDefault("most-things"));
    fireEvent.click(within(await modeControl()).getByRole("radio", { name: "Everything" }));
    await waitFor(() => expect(gateway.sets()).toHaveLength(1));
    const [write] = gateway.sets();
    expect(write.baseHash).toBe("hash-1");
    expect(write.file.agents?.nova?.mode).toBe("everything");
    expect(write.file.defaults?.mode).toBe("most-things");
    await waitFor(() => expect(screen.getByRole("switch", { name: "Own setting" })).toHaveAttribute("aria-checked", "true"));
  });

  it("choosing the site default's own segment still turns Own setting on", async () => {
    const gateway = renderTab(siteDefault("most-things"));
    fireEvent.click(within(await modeControl()).getByRole("radio", { name: "Most things" }));
    await waitFor(() => expect(gateway.sets()).toHaveLength(1));
    expect(gateway.sets()[0].file.agents?.nova?.mode).toBe("most-things");
  });

  it("Own setting turns on at the site default and off by removing the agent's mode", async () => {
    const gateway = renderTab(siteDefault("conservative"));
    await modeControl();
    fireEvent.click(screen.getByRole("switch", { name: "Own setting" }));
    await waitFor(() => expect(gateway.sets()).toHaveLength(1));
    expect(gateway.sets()[0].file.agents?.nova?.mode).toBe("conservative");
    await waitFor(() => expect(screen.getByRole("switch", { name: "Own setting" })).toHaveAttribute("aria-checked", "true"));
    fireEvent.click(screen.getByRole("switch", { name: "Own setting" }));
    await waitFor(() => expect(gateway.sets()).toHaveLength(2));
    expect(gateway.sets()[1].baseHash).toBe("hash-2");
    expect(gateway.sets()[1].file.agents?.nova).toBeUndefined();
  });

  it("says so plainly when the instance has no site default yet", async () => {
    renderTab({ version: 1 });
    const control = await modeControl();
    expect(within(control).queryByRole("radio", { checked: true })).toBeNull();
    expect(screen.getByText(/^Not set yet \(behaves as before\)\. Choosing a mode/)).toBeInTheDocument();
    expect(screen.getByText("Not set yet (behaves as before).")).toBeInTheDocument();
  });

  it("replays a change on a fresh read when the file changed underneath, keeping the other change", async () => {
    const gateway = renderTab(siteDefault("most-things"));
    await modeControl();
    gateway.externalWrite(siteDefault("most-things", { nova: { allowlist: [{ pattern: "rsync" }] } }));
    fireEvent.click(screen.getByRole("radio", { name: "Conservative" }));
    await waitFor(() => expect(gateway.store.file.agents?.nova?.mode).toBe("conservative"));
    const sets = gateway.sets();
    expect(sets.map((write) => write.baseHash)).toEqual(["hash-1", "hash-2"]);
    expect(gateway.store.file.agents?.nova?.allowlist).toEqual([{ pattern: "rsync" }]);
  });
});

describe("the programs list", () => {
  const withPrograms = () =>
    siteDefault("most-things", {
      nova: {
        allowlist: [
          { id: "py", pattern: "/usr/bin/python3", lastUsedAt: 1 },
          { id: "git", pattern: "git" },
        ],
      },
    });

  it("shows each program with its icon, its name and Always", async () => {
    renderTab(withPrograms());
    const list = await screen.findByRole("list", { name: "Programs" });
    const rows = within(list).getAllByRole("listitem");
    expect(rows).toHaveLength(2);
    expect(within(rows[0]).getByText("python3")).toBeInTheDocument();
    expect(within(rows[0]).getByText("/usr/bin/python3")).toBeInTheDocument();
    expect(rows[0].querySelector('[data-program-icon="FileCode2"]')).not.toBeNull();
    expect(rows[1].querySelector('[data-program-icon="GitBranch"]')).not.toBeNull();
    expect(within(rows[0]).getByRole("button", { name: /Always/ })).toBeInTheDocument();
    const heading = screen.getByRole("heading", { level: 3, name: "Allowed for good" });
    expect(heading.parentElement).toHaveTextContent("Allowed for good2 programs");
  });

  it("removes a program with its ×", async () => {
    const gateway = renderTab(withPrograms());
    fireEvent.click(await screen.findByRole("button", { name: "Remove python3" }));
    await waitFor(() => expect(gateway.sets()).toHaveLength(1));
    expect(gateway.sets()[0].file.agents?.nova?.allowlist).toEqual([{ id: "git", pattern: "git" }]);
  });

  it("blocks a program for good from its row, which makes the mode Custom", async () => {
    const gateway = renderTab(withPrograms());
    const list = await screen.findByRole("list", { name: "Programs" });
    const gitRow = within(list).getAllByRole("listitem")[1];
    fireEvent.click(within(gitRow).getByRole("button", { name: /Always/ }));
    fireEvent.click(await screen.findByRole("button", { name: /Blocked/ }));
    await waitFor(() => expect(gateway.sets()).toHaveLength(1));
    expect(gateway.sets()[0].file.agents?.nova?.allowlist?.[1]).toEqual({ id: "git", pattern: "git", blocked: true });
    const control = await modeControl();
    await waitFor(() =>
      expect(within(control).getByRole("radio", { name: "Custom (from Most things)" })).toHaveAttribute("aria-checked", "true"),
    );
    expect(within(gitRow).getByRole("button", { name: /Blocked/ })).toBeInTheDocument();
  });

  it("blocks a program found by path under its bare name", async () => {
    const gateway = renderTab(withPrograms());
    const list = await screen.findByRole("list", { name: "Programs" });
    fireEvent.click(within(within(list).getAllByRole("listitem")[0]).getByRole("button", { name: /Always/ }));
    fireEvent.click(await screen.findByRole("button", { name: /Blocked/ }));
    await waitFor(() => expect(gateway.sets()).toHaveLength(1));
    expect(gateway.sets()[0].file.agents?.nova?.allowlist?.[0]).toEqual({ id: "py", pattern: "python3", blocked: true, lastUsedAt: 1 });
  });

  it("cannot block a pattern that names no single program", async () => {
    renderTab(siteDefault("most-things", { nova: { allowlist: [{ pattern: "/opt/tools/*" }] } }));
    const list = await screen.findByRole("list", { name: "Programs" });
    fireEvent.click(within(list).getByRole("button", { name: /Always/ }));
    const option = await screen.findByRole("button", { name: /Blocked/ });
    expect(option).toBeDisabled();
    expect(option).toHaveTextContent("Block programs one by one, by name");
  });

  it("blocks a program by name", async () => {
    const gateway = renderTab(siteDefault("everything"));
    fireEvent.click(await screen.findByRole("button", { name: "Add a program" }));
    fireEvent.change(await screen.findByRole("textbox", { name: "Program name" }), { target: { value: " scp " } });
    fireEvent.click(screen.getByRole("button", { name: "Block" }));
    await waitFor(() => expect(gateway.sets()).toHaveLength(1));
    expect(gateway.sets()[0].file.agents?.nova?.allowlist).toEqual([{ pattern: "scp", blocked: true }]);
  });

  it("refuses a command where a program name belongs", async () => {
    const gateway = renderTab(siteDefault("everything"));
    fireEvent.click(await screen.findByRole("button", { name: "Add a program" }));
    fireEvent.change(await screen.findByRole("textbox", { name: "Program name" }), { target: { value: "rm -rf /" } });
    fireEvent.click(screen.getByRole("button", { name: "Block" }));
    expect(await screen.findByText("One program name, without arguments.")).toBeInTheDocument();
    expect(gateway.sets()).toHaveLength(0);
  });

  it.each(["*", "/opt/tools/*"])("refuses a pattern (%s) where one program belongs", async (value) => {
    const gateway = renderTab(siteDefault("everything"));
    fireEvent.click(await screen.findByRole("button", { name: "Add a program" }));
    fireEvent.change(await screen.findByRole("textbox", { name: "Program name" }), { target: { value } });
    fireEvent.click(screen.getByRole("button", { name: "Block" }));
    expect(await screen.findByText("Name one program, not a pattern.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Always" }));
    expect(gateway.sets()).toHaveLength(0);
  });

  it("says what fills the list when it is empty", async () => {
    renderTab(siteDefault("conservative"));
    expect(await screen.findByText(/Nothing allowed or blocked yet/)).toBeInTheDocument();
  });
});

describe("Custom", () => {
  const custom = () =>
    siteDefault("most-things", { nova: { allowlist: [{ pattern: "python3" }, { pattern: "rsync", blocked: true }] } });

  it("reads as Custom (from its preset) and says what changed", async () => {
    renderTab(custom());
    const control = await modeControl();
    const segment = within(control).getByRole("radio", { name: "Custom (from Most things)" });
    expect(segment).toHaveAttribute("aria-checked", "true");
    expect(segment.querySelector('[data-permission-mode-icon="custom"]')).not.toBeNull();
    expect(screen.getByText(/Plus 1 blocked program\./)).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 3, name: "Allowed and blocked for good" })).toBeInTheDocument();
  });

  it("choosing a preset asks first, then clears the blocked programs and the tool changes", async () => {
    tools.state = { agentId: "nova", stored: true, policySource: "operator-override", group: "worker", alsoAllow: ["web_fetch"], deny: ["exec"], resolved: {}, current: {} };
    const gateway = renderTab(custom());
    const control = await modeControl();
    await waitFor(() => expect(screen.getByText(/Plus 1 blocked program and 2 tool changes on the Tools tab\./)).toBeInTheDocument());
    fireEvent.click(within(control).getByRole("radio", { name: "Conservative" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(within(dialog).getByText(/rsync/)).toBeInTheDocument();
    expect(gateway.sets()).toHaveLength(0);
    fireEvent.click(within(dialog).getByRole("button", { name: "Switch and clear" }));
    await waitFor(() => expect(gateway.sets()).toHaveLength(1));
    expect(gateway.sets()[0].file.agents?.nova).toEqual({ mode: "conservative", allowlist: [{ pattern: "python3" }] });
    await waitFor(() => expect(tools.setAgentTools).toHaveBeenCalledWith(expect.anything(), "nova", { group: "worker", alsoAllow: [], deny: [] }));
  });

  it("cancelling leaves everything as it was", async () => {
    const gateway = renderTab(custom());
    fireEvent.click(within(await modeControl()).getByRole("radio", { name: "Everything" }));
    fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Cancel" }));
    expect(gateway.sets()).toHaveLength(0);
  });
});

describe("the site default", () => {
  it("is changed here, after a warning that it affects every agent without its own setting", async () => {
    const gateway = renderTab(siteDefault("most-things"));
    await modeControl();
    expect(screen.getByText("Changing the site default affects every agent without its own setting.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Change the site default" }));
    fireEvent.click(await screen.findByRole("button", { name: /^Everything/ }));
    const dialog = await screen.findByRole("alertdialog");
    expect(within(dialog).getByText(/every agent without its own setting/)).toBeInTheDocument();
    expect(gateway.sets()).toHaveLength(0);
    fireEvent.click(within(dialog).getByRole("button", { name: "Change site default" }));
    await waitFor(() => expect(gateway.sets()).toHaveLength(1));
    expect(gateway.sets()[0].baseHash).toBe("hash-1");
    expect(gateway.sets()[0].file.defaults?.mode).toBe("everything");
    expect(gateway.sets()[0].file.agents?.nova).toBeUndefined();
  });

  it("lists the agents with a setting of their own", async () => {
    renderTab(
      siteDefault("most-things", { helper: { mode: "conservative" }, nova: { mode: "everything" } }),
      NOVA,
      [NOVA, { id: "helper", name: "Helper", executionKind: "embedded" }],
    );
    const section = await screen.findByRole("list", { name: "Agents with their own setting" });
    const links = within(section).getAllByRole("link");
    expect(links.map((link) => link.textContent)).toEqual(["Helper: Conservative", "Nova: Everything"]);
    expect(links[0]).toHaveAttribute("href", "/agents/helper/settings/permissions");
  });
});

describe("agents the modes do not govern", () => {
  it("a sandboxed agent shows its jail and its tool list, read-only", async () => {
    tools.state = { agentId: "desk", stored: false, policySource: "role-default", group: "support", alsoAllow: [], deny: [], resolved: { allow: ["read", "web_search"] }, current: {} };
    const gateway = renderTab(siteDefault("most-things"), { id: "desk", name: "Desk", sandbox: true, executionKind: "embedded" });
    expect(await screen.findByText("Sandboxed: commands run in its jail.")).toBeInTheDocument();
    expect(screen.getByText(/Permission modes do not apply to it/)).toBeInTheDocument();
    expect(screen.getByText("web_search")).toBeInTheDocument();
    expect(screen.queryByRole("radiogroup")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Tools tab/ }));
    expect(openTools).toHaveBeenCalled();
    expect(gateway.request).not.toHaveBeenCalledWith("exec.approvals.get", expect.anything());
  });

  it("a shared agent is set on the instance it runs on", async () => {
    const gateway = renderTab(siteDefault("most-things"), { id: "far", name: "Far", executionKind: "a2a" });
    expect(await screen.findByText("Its permissions are set on the instance it runs on.")).toBeInTheDocument();
    expect(gateway.request).not.toHaveBeenCalled();
  });

  it("passthrough has no tools", async () => {
    renderTab(siteDefault("most-things"), { id: "passthrough", name: "Passthrough", executionKind: "embedded" });
    expect(await screen.findByText("No tools: it only relays to its model.")).toBeInTheDocument();
    expect(screen.queryByRole("radiogroup")).toBeNull();
  });
});

describe("agentPermissionSurface", () => {
  it("asks where the agent runs first, then passthrough, then the jail", () => {
    expect(agentPermissionSurface({ id: "nova", executionKind: "embedded" })).toBe("modes");
    expect(agentPermissionSurface({ id: "desk", sandbox: true, executionKind: "embedded" })).toBe("sandboxed");
    expect(agentPermissionSurface({ id: "far", sandbox: true, executionKind: "a2a" })).toBe("remote");
    expect(agentPermissionSurface({ id: "passthrough", executionKind: "embedded" })).toBe("passthrough");
    expect(agentPermissionSurface({ id: "nova" })).toBe("unclassified");
    expect(agentPermissionSurface(null)).toBe("unclassified");
  });
});

/*
 * The operator moved what they change often out of Advanced into a Settings
 * tab (2026-11-11): Settings holds Permissions, Models, Voice and Memory, and
 * Advanced keeps Tools, Prompt and Dangerous.
 */
describe("the Settings sections", () => {
  it("put Permissions first, as the default at the bare path", () => {
    expect(SETTINGS_SUB_TABS.map((tab) => tab.label)).toEqual(["Permissions", "Models", "Voice", "Memory"]);
    expect(settingsSubTabFromPath(null)).toBe("permissions");
    expect(settingsSubTabFromPath("nonsense")).toBe("permissions");
    // Computer is a harness agent's section, not an ordinary agent's.
    expect(settingsSubTabFromPath("computer")).toBe("permissions");
    expect(settingsSubTabPath("nova", "permissions")).toBe("/agents/nova/settings");
    expect(settingsSubTabPath("nova", "models")).toBe("/agents/nova/settings/models");
    expect(settingsSubTabFromPath("models")).toBe("models");
  });

  it("open on Permissions from the card's link", () => {
    const [, , agentId, tab, subTab] = permissionTabPath("nova").split("/");
    expect([agentId, tab]).toEqual(["nova", "settings"]);
    expect(settingsSubTabFromPath(subTab)).toBe("permissions");
  });

  it("keep Engram on Models, at its bare path", () => {
    expect(settingsSubTabFromPath("permissions", RESERVED_SETTINGS_SECTIONS)).toBe("models");
    expect(settingsSubTabPath("engram", "models", RESERVED_SETTINGS_SECTIONS)).toBe("/agents/engram/settings");
  });

  it("read a link from before the move in its new place", () => {
    // Approval cards and chats already sent carry /advanced/permissions.
    for (const section of ["permissions", "models", "voice", "memory"] as const) {
      expect(agentPageLocation("advanced", section)).toEqual({
        urlTab: "settings",
        urlSubTab: section,
        moved: { tab: "settings", section },
      });
    }
    // Strengths moved from Skills to Info.
    expect(agentPageLocation("skills", "strengths")).toEqual({
      urlTab: "info",
      urlSubTab: "strengths",
      moved: { tab: "info", section: "strengths" },
    });
    expect(agentPageLocation("skills", "import")).toEqual({ urlTab: "skills", urlSubTab: "import", moved: null });
    expect(agentPageLocation("advanced", "tools")).toEqual({ urlTab: "advanced", urlSubTab: "tools", moved: null });
    expect(agentPageLocation("advanced", null)).toEqual({ urlTab: "advanced", urlSubTab: null, moved: null });
    expect(agentPageLocation("info", "role")).toEqual({ urlTab: "info", urlSubTab: "role", moved: null });
  });
});

describe("the Advanced sections", () => {
  it("keep Tools, Prompt and Dangerous, with Tools at the bare path", () => {
    expect(ADVANCED_SUB_TABS.map((tab) => tab.label)).toEqual(["Tools", "Prompt", "Dangerous"]);
    expect(advancedSubTabFromPath(null)).toBe("tools");
    expect(advancedSubTabFromPath("permissions")).toBe("tools");
    expect(advancedSubTabPath("nova", "tools")).toBe("/agents/nova/advanced");
    expect(advancedSubTabPath("nova", "dangerous")).toBe("/agents/nova/advanced/dangerous");
  });
});

describe("the Permissions section on the agent page", () => {
  it("has the page's section header, headed groups and no card around any of it", async () => {
    renderTab(
      siteDefault("most-things", { nova: { mode: "everything", allowlist: [{ pattern: "python3" }] } }),
      NOVA,
      [NOVA, { id: "ada", name: "Ada" }],
    );
    await modeControl();
    const section = screen.getByTestId("agent-permissions");
    const heading = within(section).getByRole("heading", { level: 2, name: "What Nova can run" });
    expect(heading).toHaveClass("text-xl", "font-semibold");
    // The explanation line under it says where the mode comes from, and the switch sits in the header's row.
    const header = heading.closest("header")!;
    expect(header).toHaveTextContent("Its own setting, not the site default.");
    expect(within(header).getByRole("switch", { name: "Own setting" })).toBeInTheDocument();
    expect(within(section).getAllByRole("heading", { level: 3 }).map((h) => h.textContent)).toEqual([
      "Allowed for good",
      "Site default",
    ]);

    // No surface holds the section; the programs' rows are the one surface.
    for (let node: HTMLElement | null = section; node; node = node.parentElement) {
      expect(node.className).not.toMatch(/shadow-surface|bg-card/);
    }
    const programs = screen.getByRole("list", { name: "Programs" });
    expect(programs).toHaveClass("bg-card", "shadow-surface", "divide-y");
    expect(programs.parentElement?.closest(".shadow-surface, .bg-card")).toBeNull();
  });

  it("a sandboxed agent's section has the header with its tools counted, and no card", async () => {
    tools.state = { agentId: "desk", stored: false, policySource: "role-default", group: "support", alsoAllow: [], deny: [], resolved: { allow: ["read", "web_search"] }, current: {} };
    renderTab(siteDefault("most-things"), { id: "desk", name: "Desk", sandbox: true, executionKind: "embedded" });
    const heading = await screen.findByRole("heading", { level: 2, name: "Sandboxed: commands run in its jail." });
    expect(heading.closest("header")!.querySelector("[data-section-count]")).toHaveTextContent("2 tools");
    expect(screen.getByTestId("agent-permissions").className).not.toMatch(/shadow-surface|bg-card/);
  });
});
