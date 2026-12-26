/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  forgetHarnessPools,
  type HarnessPoolListEntry,
  type HarnessPoolView,
} from "@/gateway/harnessPool";
import type { RoutingRule } from "@/gateway/routing";

const state = vi.hoisted(() => ({
  gateway: {
    httpBaseUrl: "https://mai.example.test",
    request: vi.fn(async (_method: string, _params?: Record<string, unknown>): Promise<unknown> => ({ ok: false })),
    on: vi.fn(() => () => {}),
  },
  routing: {
    getTable: vi.fn(async () => ({}) as unknown),
    setTable: vi.fn(async (_table: unknown) => ({ diagnostics: [] })),
    setModelSwitch: vi.fn(async () => {}),
  },
  toast: { success: vi.fn(), error: vi.fn() },
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => state.gateway,
  useGatewayStatus: () => ({ status: "connected", error: null }),
}));
vi.mock("@/gateway/useVisiblePolling", () => ({ useVisiblePolling: vi.fn() }));
vi.mock("@/gateway/routing", async (original) => ({
  ...(await original<typeof import("@/gateway/routing")>()),
  useRoutingApi: () => state.routing,
}));
vi.mock("@/monitors/hooks", () => ({ useConnectedModels: () => ({ models: [], providers: [], loading: false, error: null }) }));
vi.mock("@/components/ModelRoutingEditor", () => ({
  ModelRoutingEditor: (props: {
    modelList: string[];
    onChange: (list: string[]) => void;
    onApply?: () => void;
    isDirty?: boolean;
    header?: (controls: { addModel: null }) => React.ReactNode;
  }) => (
    <div data-testid="routing-list">
      {props.header?.({ addModel: null })}
      <ul>
        {props.modelList.map((entry) => (
          <li key={entry}>{entry}</li>
        ))}
      </ul>
      <button type="button" onClick={() => props.onChange([...props.modelList, "anthropic/claude-haiku-5"])}>
        add haiku
      </button>
      <button type="button" disabled={!props.isDirty} onClick={props.onApply}>
        apply
      </button>
    </div>
  ),
}));
vi.mock("@/site-assist/SiteAssistContext", () => ({
  useAssistDefinition: vi.fn(),
  useSiteAssist: () => ({ openWithPrompt: vi.fn(), activeDefinition: null }),
}));
vi.mock("@/components/ProviderLogo", () => ({ ProviderLogo: () => null }));
vi.mock("sonner", () => ({ toast: state.toast }));

import AdminHarnesses from "@/pages/admin/AdminHarnesses";
import AdminRouting from "@/pages/admin/AdminRouting";

const NOW = Date.UTC(2026, 10, 17, 12, 0, 0);
const MIN = 60_000;

const RULE: RoutingRule = {
  id: "harness-claude",
  enabled: true,
  when: [{ provider: "scope", value: "harness:claude" }],
  use: { models: ["anthropic/claude-opus-5-5[high]"] },
};

const entry = (profileId: string, patch: Partial<HarnessPoolListEntry> = {}): HarnessPoolListEntry => ({
  profileId,
  provider: "anthropic",
  phrase: "in_your_plan",
  canBill: false,
  state: "ready",
  ...patch,
});

const WORK = entry("anthropic:work", { label: "work@example.com" });
const SPARE = entry("anthropic:spare", {
  label: "Spare key",
  phrase: "pay_per_use",
  canBill: true,
  state: "cooling",
  restingUntil: NOW + 164 * MIN,
  reason: "weekly-limit",
});

function poolView(patch: Partial<HarnessPoolView> = {}): HarnessPoolView {
  return {
    harness: "claude",
    scope: "harness:claude",
    transportMode: "endpoint-routed",
    poolId: "default",
    poolName: "Default Pool",
    routingProfile: "claude-code",
    profile: "claude-code",
    rule: RULE,
    onLimit: "fallover",
    list: [WORK, SPARE],
    pools: [],
    sessions: [
      {
        sessionKey: "agent:claude:acp:abc123",
        label: "Fix the login bug",
        state: "running",
        mode: "persistent",
        liveTurn: true,
        lastActivityAt: NOW - 2 * MIN,
        accounts: [{ provider: "anthropic", profileId: "anthropic:work" }],
      },
    ],
    now: NOW,
    ...patch,
  };
}

const NO_USES = { harnessAgents: [], agents: [], rules: [], default: false };
const PROFILES = [
  { id: "claude-code", label: "Claude Code", harness: "claude", models: ["anthropic/claude-opus-5-5"], onLimit: "fallover", followsCatalogue: true, usedBy: { ...NO_USES, harnessAgents: ["claude"] } },
  { id: "gpt-coding", label: "GPT for code", models: ["openai-codex/gpt-6.2-sol"], onLimit: "wait", usedBy: { ...NO_USES, harnessAgents: ["robin"] } },
  { id: "spare", label: "Spare", models: ["openrouter/z-ai/glm-5"], onLimit: "fallover", usedBy: NO_USES },
];

function answer(view: HarnessPoolView | ((harness: string) => HarnessPoolView) | Error) {
  const base = (harness: string) => (view instanceof Error ? undefined : typeof view === "function" ? view(harness) : view);
  state.gateway.request.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
    if (method === "harnesses.pool.get") {
      if (view instanceof Error) return { ok: false, error: { message: view.message } };
      return { ok: true, payload: base(String(params?.harness)) };
    }
    if (method === "pools.list") {
      return {
        ok: true,
        payload: {
          defaultPoolId: "default",
          pools: [
            { id: "default", name: "Default Pool", isDefault: true, accountOrder: ["anthropic:work", "anthropic:spare"], strategy: { kind: "inherit" }, accountCount: 2 },
          ],
        },
      };
    }
    if (method === "onboard.status") return { ok: true, payload: { providers: [] } };
    if (method === "cooldowns.clear") return { ok: true, payload: {} };
    if (method === "harnesses.settings.set") return { ok: true, payload: { ok: true } };
    if (method === "routing.profiles.set") return { ok: true, payload: { profile: { id: params?.id } } };
    if (method === "routing.profiles.list") return { ok: true, payload: { profiles: PROFILES } };
    return { ok: false };
  });
}

function open(path = "/admin/harnesses/claude") {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <AdminHarnesses />
    </MemoryRouter>,
  );
}

const poolCalls = () => state.gateway.request.mock.calls.filter(([method]) => method === "harnesses.pool.get");
const profileWrites = () => state.gateway.request.mock.calls.filter(([method]) => method === "routing.profiles.set");

beforeEach(() => {
  vi.stubGlobal("PointerEvent", MouseEvent);
  forgetHarnessPools();
  state.gateway.request.mockReset();
  state.routing.getTable.mockReset().mockResolvedValue({ rules: [RULE] });
  state.routing.setTable.mockReset().mockResolvedValue({ diagnostics: [] });
  state.toast.success.mockReset();
  state.toast.error.mockReset();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("the option at a limit", () => {
  it("saves Wait on the harness's built-in routing profile, by the call the routing tool makes, and nothing else", async () => {
    answer(poolView());
    open();
    fireEvent.click(await screen.findByRole("radio", { name: "Wait" }));
    await waitFor(() => expect(profileWrites()).toHaveLength(1));
    expect(profileWrites()[0]?.[1]).toEqual({ id: "claude-code", onLimit: "wait" });
    expect(state.routing.setTable).not.toHaveBeenCalled();
    await waitFor(() => expect(state.toast.success).toHaveBeenCalledWith("Claude Code will wait for an account to come back"));
  });

  it("shows what the rule holds, and says why it cannot be chosen before the harness has a rule", async () => {
    answer(poolView({ rule: null, onLimit: "fallover" }));
    open();
    const wait = await screen.findByRole("radio", { name: "Wait" });
    expect((wait as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/Choose a model for Claude Code below first/)).toBeTruthy();
    fireEvent.click(wait);
    expect(profileWrites()).toHaveLength(0);
  });

  it("reads a rule set to wait as Wait", async () => {
    answer(poolView({ rule: { ...RULE, onLimit: "wait" }, onLimit: "wait" }));
    open();
    const wait = await screen.findByRole("radio", { name: "Wait" });
    expect(wait.getAttribute("aria-checked")).toBe("true");
    expect(screen.getByText(/stays on its account and waits for it to come back/)).toBeTruthy();
  });

  it("says when sessions are waiting, and when the first account comes back", async () => {
    answer(
      poolView({
        sessions: [
          {
            sessionKey: "agent:claude:acp:w1",
            label: "Write the migration",
            state: "idle",
            mode: "persistent",
            liveTurn: false,
            lastActivityAt: NOW - 5 * MIN,
            accounts: [{ provider: "anthropic", profileId: "anthropic:work" }],
            waiting: { until: NOW + 40 * MIN, since: NOW - 5 * MIN, reason: "all-accounts-resting" },
          },
        ],
      }),
    );
    open();
    expect(await screen.findByText(/1 session is waiting for an account\. The first one comes back in 40m\./)).toBeTruthy();
    const row = (await screen.findByText("Write the migration")).closest("li") as HTMLElement;
    expect(within(row).getByText("Waiting for an account")).toBeTruthy();
    expect(within(row).getByText(/On work@example\.com/)).toBeTruthy();
    expect(within(row).getByText(/Account back in 40m/)).toBeTruthy();
  });
});

describe("the model", () => {
  it("saves a changed chain on the harness's built-in routing profile, whose writer keeps the rule's limit option", async () => {
    answer(poolView({ rule: { ...RULE, onLimit: "wait" }, onLimit: "wait" }));
    open();
    await screen.findByText("anthropic/claude-opus-5-5[high]");
    fireEvent.click(screen.getByRole("button", { name: "add haiku" }));
    fireEvent.click(screen.getByRole("button", { name: "apply" }));
    await waitFor(() => expect(profileWrites()).toHaveLength(1));
    expect(profileWrites()[0]?.[1]).toEqual({
      id: "claude-code",
      models: ["anthropic/claude-opus-5-5[high]", "anthropic/claude-haiku-5"],
    });
  });

  it("reads a rule that picks its models by a list, and sends the operator to Advanced Routing to change it", async () => {
    answer(poolView({ rule: { ...RULE, use: { list: "main" } } }));
    open();
    expect(await screen.findByText(/takes its models from the list “main”/)).toBeTruthy();
    expect(screen.getByRole("link", { name: "Open Advanced Routing" }).getAttribute("href")).toBe("/admin/routing?section=rules");
    expect(screen.queryByTestId("routing-list")).toBeNull();
  });
});

describe("reading and mode navigation", () => {
  it("says so, with a way to try again, when the first read fails", async () => {
    answer(new Error("The runtime did not answer"));
    open();
    expect(await screen.findByText("Claude Code could not be loaded")).toBeTruthy();
    expect(screen.getByText("The runtime did not answer")).toBeTruthy();
    answer(poolView());
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("work@example.com")).toBeTruthy();
  });

  it("shows Endpoint-routed and Machine-signed-in harness selectors with deep-link URLs", async () => {
    state.routing.getTable.mockResolvedValue({
      rules: [{ id: "harness-aider", when: [{ provider: "scope", value: "harness:aider" }], use: { models: ["google/gemini-3-pro"] } }],
    });
    answer(poolView());
    open("/admin/harnesses/codex");
    const codex = await screen.findByRole("link", { name: "Codex" });
    expect(codex.getAttribute("aria-current")).toBe("page");
    expect(screen.getByRole("link", { name: "Claude Code" }).getAttribute("href")).toBe("/admin/harnesses/claude");
    expect(codex.getAttribute("href")).toBe("/admin/harnesses/codex");
    expect(await screen.findByRole("link", { name: "aider" })).toHaveAttribute("href", "/admin/harnesses/aider");
    expect(screen.queryByRole("link", { name: "Gemini CLI" })).toBeNull();
    expect(screen.getByRole("link", { name: "Antigravity CLI" })).toHaveAttribute("href", "/admin/harnesses/antigravity");
  });
});

describe("the Profiles tab (now under Routing & Models)", () => {
  it("lists each harness's own profile with a way to its tab, and the custom ones with who uses them", async () => {
    answer(poolView());
    render(
      <MemoryRouter initialEntries={["/admin/routing/profiles"]}>
        <AdminRouting />
      </MemoryRouter>,
    );
    expect(await screen.findByText("GPT for code")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Profiles" }).getAttribute("aria-current")).toBe("page");
    expect(screen.getByRole("link", { name: "Edit on its tab" }).getAttribute("href")).toBe("/admin/harnesses/claude");
    expect(screen.getByText(/Used by 1 agent/, { selector: "[data-profile='gpt-coding'] p" })).toBeTruthy();
    expect((screen.getByRole("button", { name: "Delete GPT for code" }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "Delete Spare" }) as HTMLButtonElement).disabled).toBe(false);
    expect(poolCalls()).toHaveLength(0);
    expect(screen.getByRole("region", { name: "Each harness's own" }).textContent).toContain("1 profile");
    expect(screen.getByRole("region", { name: "Each harness's own" }).textContent).not.toContain("1 profiles");
    expect(screen.getByRole("region", { name: "Your profiles" }).textContent).toContain("2 profiles");
  });

  it("makes a new profile from its name, with the models chosen, through routing.profiles.set", async () => {
    answer(poolView());
    render(
      <MemoryRouter initialEntries={["/admin/routing/profiles"]}>
        <AdminRouting />
      </MemoryRouter>,
    );
    fireEvent.change(await screen.findByLabelText("New profile's name"), { target: { value: "Cheap and fast" } });
    fireEvent.click(screen.getByRole("button", { name: "New profile" }));
    fireEvent.click(await screen.findByRole("button", { name: "add haiku" }));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(profileWrites()).toHaveLength(1));
    expect(profileWrites()[0]?.[1]).toEqual({
      id: "cheap-and-fast",
      label: "Cheap and fast",
      models: ["anthropic/claude-haiku-5"],
      onLimit: "fallover",
    });
  });
});

const CLAUDE_SETTINGS: NonNullable<HarnessPoolView["settings"]> = {
  maker: "Anthropic",
  reporting: {
    on: false,
    source: "default",
    switches: "DISABLE_TELEMETRY=1, DO_NOT_TRACK=1",
    alsoStops: "Also stops its auto-update and release notes.",
    note: "Its error reports go out only on a direct Pro, Max or Ultra sign-in.",
    sources: ["https://code.claude.com/docs/en/data-usage"],
  },
  connectors: {
    on: false,
    source: "default",
    service: "claude.ai",
    switches: "ENABLE_CLAUDEAI_MCP_SERVERS=false",
    doc: "https://code.claude.com/docs/en/env-vars",
  },
};

describe("Reporting", () => {
  const settingWrites = () => state.gateway.request.mock.calls.filter(([method]) => method === "harnesses.settings.set");
  const rowNamed = async (name: string) => (await screen.findByRole("heading", { name })).closest("section") as HTMLElement;

  it("shows reporting to the maker and the claude.ai connectors off by default, with what off sets and also stops", async () => {
    answer(poolView({ settings: CLAUDE_SETTINGS }));
    open();
    const row = await rowNamed("Reporting to Anthropic");
    expect(within(row).getByRole("switch")).toHaveAttribute("aria-checked", "false");
    expect(row.textContent).toContain("Telemetry and error reports Claude Code sends Anthropic itself, outside Arc.");
    expect(row.textContent).not.toMatch(/usage/i);
    expect(row.textContent).toContain("DISABLE_TELEMETRY=1");
    expect(row.textContent).toContain("auto-update");
    expect(row.textContent).toContain("Pro, Max or Ultra");
    expect(row.textContent).toContain("Off by default.");
    expect(within(row).queryByRole("button", { name: "Use default" })).toBeNull();
    const connectors = await rowNamed("Load my claude.ai connectors");
    expect(within(connectors).getByRole("switch")).toHaveAttribute("aria-checked", "false");
    expect(connectors.textContent).toContain("ENABLE_CLAUDEAI_MCP_SERVERS=false");
    // A switch's long name breaks inside the text's column, clear of the control beside it.
    expect(within(row).getByText(/DISABLE_TELEMETRY=1/)).toHaveClass("break-words");
    expect(within(connectors).getByText(/ENABLE_CLAUDEAI_MCP_SERVERS=false/)).toHaveClass("break-words");
  });

  it("turns reporting on through harnesses.settings.set, and puts a choice back on its default", async () => {
    answer(poolView({ settings: CLAUDE_SETTINGS }));
    open();
    fireEvent.click(within(await rowNamed("Reporting to Anthropic")).getByRole("switch"));
    await waitFor(() => expect(settingWrites()).toHaveLength(1));
    expect(settingWrites()[0]?.[1]).toEqual({ harness: "claude", setting: "reporting", value: "on" });
    await waitFor(() => expect(state.toast.success).toHaveBeenCalled());

    cleanup();
    forgetHarnessPools();
    answer(
      poolView({
        settings: { ...CLAUDE_SETTINGS, reporting: { ...CLAUDE_SETTINGS.reporting!, on: true, source: "chosen", choice: "on" } },
      }),
    );
    open();
    const chosen = await rowNamed("Reporting to Anthropic");
    expect(within(chosen).getByRole("switch")).toHaveAttribute("aria-checked", "true");
    expect(chosen.textContent).toContain("You turned it on.");
    fireEvent.click(within(chosen).getByRole("button", { name: "Use default" }));
    await waitFor(() => expect(settingWrites()).toHaveLength(2));
    expect(settingWrites()[1]?.[1]).toEqual({ harness: "claude", setting: "reporting", value: "default" });
  });

  it("shows OpenCode's line with no switch, since it sends no reports of its own", async () => {
    answer(poolView({ harness: "opencode", settings: { maker: "OpenCode", noReporting: "OpenCode sends no telemetry of its own." } }));
    open("/admin/harnesses/opencode");
    const row = await rowNamed("Reporting to OpenCode");
    expect(row.textContent).toContain("OpenCode sends no telemetry of its own.");
    expect(within(row).queryByRole("switch")).toBeNull();
  });
});
