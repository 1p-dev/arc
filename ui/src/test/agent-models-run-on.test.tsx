/** @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Run on in an ordinary agent's own Settings > Models: each model says where it runs, a coding harness is offered only
 * once the runtime has said this agent can use it, and the choice is saved in the agent's own route. The page, its
 * editor and the routing API are the real ones; the gateway answers.
 */

const state = vi.hoisted(() => ({ agents: [] as unknown[], request: vi.fn() }));

vi.mock("@/monitors/hooks", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/monitors/hooks")>()),
  useAgentsMonitor: () => ({
    data: { defaultId: "main", mainKey: "agent:main:main", agents: state.agents },
    loading: false,
    error: null,
  }),
  useAgentTags: () => ({ tags: [], refetch: vi.fn() }),
  useAllTags: () => ({ tags: [], refetch: vi.fn() }),
  usePromptConfig: () => ({ config: null }),
  useConnectedModels: () => ({
    models: [
      { id: "claude-sonnet-5", name: "Claude Sonnet 5", provider: "anthropic" },
      { id: "gpt-6", name: "GPT 6", provider: "openai-codex" },
    ],
    allModels: [],
    providers: [],
    loading: false,
    error: null,
  }),
}));
vi.mock("@/gateway/hooks", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/hooks")>()),
  useGatewayStatus: () => ({ status: "connected", error: null }),
}));
vi.mock("@/hooks/use-mobile", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/hooks/use-mobile")>()),
  useIsMobile: () => false,
}));
vi.mock("@/gateway/jobsApi", () => ({
  useJobsApi: () => ({ listNamedWorkspaces: async () => [], getNamedWorkspace: async () => null }),
  useProviderAccounts: () => ({ data: {}, loading: false, refetch: vi.fn() }),
}));
vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => ({ enabled: true, ready: true, scopeProjectId: undefined, selectedProject: undefined }),
  useProjectOptional: () => null,
}));
vi.mock("@/contexts/SessionContext", () => ({ useSession: () => ({ setSelectedAgentId: vi.fn() }) }));
vi.mock("@/contexts/DevModeContext", () => ({ useDevMode: () => ({ devMode: false }) }));
vi.mock("@/components/PageShell", () => ({
  default: ({ stickyHeader, pageHeader, children }: { stickyHeader?: ReactNode; pageHeader?: ReactNode; children?: ReactNode }) =>
    createElement("main", null, stickyHeader, pageHeader, children),
}));
vi.mock("@/components/panels/PageWithTabs", () => ({
  PageWithTabs: ({ children }: { children: ReactNode }) => createElement("div", null, children),
}));
vi.mock("@/components/pools/AgentAccountPoolRow", () => ({ AgentAccountPoolRow: () => null }));
vi.mock("@/components/workspace/WorkspaceExplorer", () => ({ default: () => null }));
vi.mock("@/components/permissions/useAgentPermissions", () => ({ useAgentPermissions: () => ({ display: null }) }));
vi.mock("@/pages/agents/AvatarEditable", () => ({ AvatarEditable: () => null }));
vi.mock("@/pages/agents/AgentTagsEditor", () => ({ AgentTagsEditor: () => null }));
vi.mock("@/components/AgentChatButton", () => ({ AgentChatButton: () => null }));
vi.mock("@/monitors/instances", () => ({
  agentsMonitor: { data: null, loading: false, error: null, on: vi.fn(() => () => {}), refresh: vi.fn() },
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { GatewayContext } from "@/gateway/store";
import { formatAvailabilityUntil } from "@/lib/modelAvailability";
import AgentDetail from "@/pages/AgentDetail";

const FIRST = "anthropic/claude-sonnet-5[high]";
const SECOND = "openai-codex/gpt-6";
const REFUSED = 'Account pool "Shop" does not allow Codex.';
const APPS = ["claude", "codex", "kimi", "opencode", "copilot", "antigravity"];

const ANSWER = {
  ok: true,
  payload: {
    harnesses: [
      { harness: "arc", eligible: true },
      { harness: "claude", eligible: true },
      { harness: "codex", eligible: false, code: "pool_harness_not_allowed", reason: REFUSED },
    ],
  },
};

/** What the runtime answers for `routing.eligibleHarnesses`; each test sets its own. */
let eligible: () => Promise<unknown>;

function renderModels(agentId: string) {
  return render(
    <MemoryRouter initialEntries={[`/agents/${agentId}/settings/models`]}>
      <GatewayContext.Provider
        value={{ status: "connected", request: state.request, on: () => () => {}, onStatus: () => () => {}, onEvent: () => () => {} } as never}
      >
        <Routes>
          <Route path="/agents/:name/*" element={<AgentDetail />} />
        </Routes>
      </GatewayContext.Provider>
    </MemoryRouter>,
  );
}

async function openRunOn(model: string) {
  fireEvent.click(await screen.findByRole("button", { name: `Run on Auto for ${model}` }));
  return screen.findByRole("radiogroup", { name: `Choose where to run ${model}` });
}

const option = (menu: HTMLElement, id: string) =>
  menu.querySelector<HTMLButtonElement>(`[data-run-on-option="${id}"]`)!;

beforeEach(() => {
  state.agents = [
    { id: "ada", name: "Ada", executionKind: "embedded", profile: { strengths: "Writes" } },
    { id: "engram", name: "Engram", executionKind: "embedded" },
  ];
  eligible = async () => ANSWER;
  state.request.mockReset();
  state.request.mockImplementation(async (method: string) => {
    if (method === "routing.eligibleHarnesses") return eligible();
    if (method === "routing.get") {
      const rule = (agent: string) => ({
        id: `agent-${agent}`,
        when: [{ provider: "agent", value: agent }],
        use: { models: [FIRST, SECOND] },
      });
      return { ok: true, payload: { table: { rules: [rule("ada"), rule("engram")] } } };
    }
    return { ok: true, payload: {} };
  });
});

afterEach(cleanup);

describe("Run on in an ordinary agent's own models", () => {
  it("asks about this agent and model, and greys out what the agent can't use with the runtime's reason", async () => {
    renderModels("ada");
    const menu = await openRunOn("Claude Sonnet 5");
    expect(await within(menu).findByText(REFUSED)).toBeInTheDocument();
    expect(state.request).toHaveBeenCalledWith("routing.eligibleHarnesses", { entry: FIRST, agentId: "ada" });

    expect(option(menu, "codex")).toBeDisabled();
    expect(option(menu, "claude")).toBeEnabled();
    // An app the answer leaves out is not offered either.
    expect(option(menu, "kimi")).toBeDisabled();
  });

  it("shows a time in the runtime's reason as the reader's own", async () => {
    const until = new Date();
    until.setHours(23, 59, 0, 0);
    const reason = `Antigravity CLI's sign-in on studio-pc is waiting: at its limit until ${until.toISOString()}.`;
    eligible = async () => ({
      ok: true,
      payload: { harnesses: [{ harness: "antigravity", eligible: false, code: "pool_sign_in_resting", reason }] },
    });
    renderModels("ada");
    const menu = await openRunOn("Claude Sonnet 5");
    const clock = formatAvailabilityUntil(until.getTime());
    expect(await within(menu).findByText(reason.replace(until.toISOString(), clock))).toBeInTheDocument();
  });

  /** Antigravity refused with this code, and its row in the first model's menu. */
  const refusedWith = async (code: string) => {
    const reason = `The runtime's reason for ${code}.`;
    eligible = async () => ({
      ok: true,
      payload: { harnesses: [{ harness: "antigravity", eligible: false, code, reason }] },
    });
    renderModels("ada");
    const menu = await openRunOn("Claude Sonnet 5");
    expect(await within(menu).findByText(reason)).toBeInTheDocument();
    return option(menu, "antigravity");
  };

  it("lets an app be picked while its sign-in is only at its limit", async () => {
    const antigravity = await refusedWith("pool_sign_in_resting");
    expect(antigravity).toBeEnabled();
    fireEvent.click(antigravity);
    expect(await screen.findByRole("button", { name: /^Run on Antigravity.* for Claude Sonnet 5$/ })).toBeInTheDocument();
  });

  it.each([
    "pool_unreadable",
    "pool_sign_in_refs_unreadable",
    "pool_sign_in_not_listed",
    "pool_sign_in_computer_missing",
    "pool_sign_in_not_signed_in",
    "pool_sign_in_parked",
    "pool_sign_in_agent_use_off",
    "pool_sign_in_none_usable",
    "pool_sign_in_revoked",
    "harness_settings_unreadable",
    "pool_harness_not_allowed",
    "ordinary_agent_computer_not_approved",
  ])("keeps an app greyed out for a refusal that is no limit: %s", async (code) => {
    expect(await refusedWith(code)).toBeDisabled();
  });

  it("saves the choice on that model alone, in the agent's own route", async () => {
    renderModels("ada");
    const menu = await openRunOn("Claude Sonnet 5");
    await waitFor(() => expect(option(menu, "claude")).toBeEnabled());
    fireEvent.click(option(menu, "claude"));
    expect(await screen.findByRole("button", { name: "Run on Claude Code for Claude Sonnet 5" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(state.request).toHaveBeenCalledWith("routing.set", expect.anything()));
    const [, saved] = state.request.mock.calls.find(([method]) => method === "routing.set")!;
    expect(saved.table.rules[0]).toMatchObject({
      id: "agent-ada",
      when: [{ provider: "agent", value: "ada" }],
      use: { models: ["anthropic/claude-sonnet-5[high,harness=claude]", SECOND] },
    });
  });

  it("offers no app until the runtime has answered, only Auto and Arc", async () => {
    let answer: (value: unknown) => void = () => {};
    eligible = () => new Promise((resolve) => (answer = resolve));
    renderModels("ada");
    const menu = await openRunOn("Claude Sonnet 5");

    expect(screen.getByText("Checking where this agent can run…")).toBeInTheDocument();
    for (const id of APPS) expect(option(menu, id), id).toBeDisabled();
    for (const id of ["auto", "arc"]) expect(option(menu, id), id).toBeEnabled();

    await act(async () => answer(ANSWER));
    expect(option(menu, "claude")).toBeEnabled();
    expect(screen.queryByText("Checking where this agent can run…")).toBeNull();
  });

  it("offers no app when the check fails, and says so", async () => {
    eligible = async () => ({ ok: false, error: { message: "The check failed." } });
    renderModels("ada");
    const menu = await openRunOn("Claude Sonnet 5");
    expect(await screen.findByText("The check failed.")).toBeInTheDocument();
    for (const id of APPS) expect(option(menu, id), id).toBeDisabled();
    expect(option(menu, "arc")).toBeEnabled();
  });

  it("says what runs on Arc all the same only while a model names an app", async () => {
    const line = "Chats started by a schedule or a channel message, and sub-agents, run on Arc.";
    const stops = /If the app a model runs on can't start, the chat stops and says why\./;
    renderModels("ada");
    const menu = await openRunOn("Claude Sonnet 5");
    await waitFor(() => expect(option(menu, "claude")).toBeEnabled());
    expect(screen.queryByText(line)).toBeNull();
    expect(screen.queryByText(stops)).toBeNull();
    fireEvent.click(option(menu, "claude"));
    expect(await screen.findByText(line)).toBeInTheDocument();
    expect(screen.getByText(stops)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Run on Claude Code for Claude Sonnet 5" }));
    const again = await screen.findByRole("radiogroup", { name: "Choose where to run Claude Sonnet 5" });
    fireEvent.click(option(again, "arc"));
    await waitFor(() => expect(screen.queryByText(line)).toBeNull());
  });

  it("is not offered for the memory agent", async () => {
    renderModels("engram");
    expect(await screen.findByText("Claude Sonnet 5")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Run on / })).toBeNull();
  });
});
