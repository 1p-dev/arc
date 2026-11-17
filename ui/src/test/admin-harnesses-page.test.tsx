/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { forgetHarnessPools, type HarnessPoolView } from "@/gateway/harnessPool";
import type { RoutingRule, RoutingTable } from "@/gateway/routing";

/**
 * Admin > Harnesses: a harness's pool, its option at a limit, its model and its sessions, from `harnesses.pool.get`,
 * with the rule written through the routing write and a cooldown cleared through `cooldowns.clear`. The runtime's
 * contract is runtime/src/gateway/harness-pool/view.ts; the gateway here answers in its shape.
 */

const state = vi.hoisted(() => ({
  gateway: {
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
// The routing list is its own component with its own tests; here it is a list of the chain with an Apply.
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
vi.mock("sonner", () => ({ toast: state.toast }));

import AdminHarnesses from "@/pages/admin/AdminHarnesses";

const NOW = Date.UTC(2026, 10, 17, 12, 0, 0);
const MIN = 60_000;

const RULE: RoutingRule = {
  id: "harness-claude",
  enabled: true,
  when: [{ provider: "scope", value: "harness:claude" }],
  use: { models: ["anthropic/claude-opus-5-5[high]"] },
};

function poolView(patch: Partial<HarnessPoolView> = {}): HarnessPoolView {
  return {
    harness: "claude",
    scope: "harness:claude",
    rule: RULE,
    onLimit: "fallover",
    pools: [
      {
        provider: "anthropic",
        accounts: [
          { profileId: "anthropic:work", label: "work@example.com", canBill: false },
          {
            profileId: "anthropic:spare",
            label: "Spare key",
            canBill: true,
            restingUntil: NOW + 164 * MIN,
            reason: "weekly-limit",
          },
        ],
      },
    ],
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

/** The runtime's answers: the pool per harness, and the writes that succeed. */
function answer(view: HarnessPoolView | ((harness: string) => HarnessPoolView) | Error) {
  state.gateway.request.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
    if (method === "harnesses.pool.get") {
      if (view instanceof Error) return { ok: false, error: { message: view.message } };
      return { ok: true, payload: typeof view === "function" ? view(String(params?.harness)) : view };
    }
    if (method === "cooldowns.clear") return { ok: true, payload: {} };
    return { ok: false };
  });
}

function open(path = "/admin/harnesses") {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <AdminHarnesses />
    </MemoryRouter>,
  );
}

const poolCalls = () => state.gateway.request.mock.calls.filter(([method]) => method === "harnesses.pool.get");

beforeEach(() => {
  forgetHarnessPools();
  state.gateway.request.mockReset();
  state.routing.getTable.mockReset().mockResolvedValue({ rules: [RULE] });
  state.routing.setTable.mockReset().mockResolvedValue({ diagnostics: [] });
  state.toast.success.mockReset();
  state.toast.error.mockReset();
});
afterEach(() => cleanup());

describe("the pool", () => {
  it("lists the accounts with the cooling one's reason and time, and says Ready for the other", async () => {
    answer(poolView());
    open();
    const spare = await screen.findByText("Spare key");
    const row = spare.closest("li") as HTMLElement;
    // The order is Accounts' with a cooling account at the end, and the section says so.
    expect(screen.getByText(/tried in the order Accounts lists them\. A cooling account moves to the end until its cooldown ends\./)).toBeTruthy();
    expect(within(row).getByText(/^Cooling 2h 44m$/)).toBeTruthy();
    expect(within(row).getByText(/^Weekly usage limit reached\. Back /)).toBeTruthy();
    expect(within(row).getByText("Pay per use")).toBeTruthy();
    const work = (await screen.findByText("work@example.com")).closest("li") as HTMLElement;
    expect(within(work).getByText(/^Ready\b/)).toBeTruthy();
    expect(within(work).getByText(/1 session on it/)).toBeTruthy();
    expect(within(work).getByText("In your plan")).toBeTruthy();
    // Accounts are placed and ordered on Accounts: the page links there and has no control for it.
    expect(screen.getByRole("link", { name: "Manage accounts" }).getAttribute("href")).toBe("/admin/accounts");
    expect(screen.queryByRole("button", { name: /turn off|reorder|move/i })).toBeNull();
  });

  it("clears one account's cooldown by its profile id, then reads the pool again", async () => {
    answer(poolView());
    open();
    fireEvent.click(await screen.findByRole("button", { name: "Clear the cooldown for Spare key" }));
    await waitFor(() =>
      expect(state.gateway.request).toHaveBeenCalledWith("cooldowns.clear", { profileId: "anthropic:spare" }),
    );
    await waitFor(() => expect(state.toast.success).toHaveBeenCalledWith("Spare key: cooldown cleared"));
    await waitFor(() => expect(poolCalls().length).toBeGreaterThan(1));
    // Only the cooling account has one.
    expect(screen.getAllByRole("button", { name: /^Clear the cooldown for/ })).toHaveLength(1);
  });

  it("offers Clear cooldown only for a usage limit's cooldown: an account paused after failed requests has no reason and no button", async () => {
    answer(
      poolView({
        pools: [
          { provider: "anthropic", accounts: [{ profileId: "anthropic:flaky", label: "Flaky", canBill: false, restingUntil: NOW + 5 * MIN }] },
        ],
      }),
    );
    open();
    const row = (await screen.findByText("Flaky")).closest("li") as HTMLElement;
    expect(within(row).getByText("Cooling 5m")).toBeTruthy();
    expect(within(row).queryByRole("button", { name: /Clear the cooldown/ })).toBeNull();
  });

  it("does not say a cooldown was cleared when the runtime refused to clear it", async () => {
    answer(poolView());
    state.gateway.request.mockImplementation(async (method: string) => {
      if (method === "harnesses.pool.get") return { ok: true, payload: poolView() };
      if (method === "cooldowns.clear") return { ok: false, error: { message: "missing scope: operator.write" } };
      return { ok: false };
    });
    open();
    fireEvent.click(await screen.findByRole("button", { name: "Clear the cooldown for Spare key" }));
    await waitFor(() =>
      expect(state.toast.error).toHaveBeenCalledWith("Couldn't clear Spare key's cooldown: missing scope: operator.write"),
    );
    expect(state.toast.success).not.toHaveBeenCalled();
  });

  it("treats a cooldown whose time has passed as spent", async () => {
    answer(
      poolView({
        pools: [{ provider: "anthropic", accounts: [{ profileId: "anthropic:a", label: "Old", canBill: false, restingUntil: NOW - MIN }] }],
      }),
    );
    open();
    const row = (await screen.findByText("Old")).closest("li") as HTMLElement;
    expect(within(row).getByText(/^Ready\b/)).toBeTruthy();
    expect(screen.queryByText(/^Cooling/)).toBeNull();
  });

  it("says so when the harness has no pool at all, with the way to Accounts", async () => {
    answer(poolView({ harness: "codex", scope: "harness:codex", rule: null, pools: [], sessions: [] }));
    open("/admin/harnesses/codex");
    expect(await screen.findByText("Codex has no accounts to run on")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Open Accounts" }).getAttribute("href")).toBe("/admin/accounts");
    expect(screen.getByText("No Codex sessions yet")).toBeTruthy();
    expect(poolCalls()[0][1]).toEqual({ harness: "codex" });
  });
});

describe("the option at a limit", () => {
  it("writes Wait into the harness's own rule and leaves the rest of the table alone", async () => {
    const other: RoutingRule = { id: "agent-main", when: [{ provider: "agent", value: "main" }], use: { models: ["openai/gpt-5"] } };
    const table: RoutingTable = { default: { models: ["openai/gpt-5"] }, rules: [other, { ...RULE, role: "coding" }] };
    state.routing.getTable.mockResolvedValue(table);
    answer(poolView());
    open();
    fireEvent.click(await screen.findByRole("radio", { name: "Wait" }));
    await waitFor(() => expect(state.routing.setTable).toHaveBeenCalledTimes(1));
    expect(state.routing.setTable.mock.calls[0][0]).toEqual({
      default: { models: ["openai/gpt-5"] },
      rules: [other, { ...RULE, role: "coding", onLimit: "wait" }],
    });
    await waitFor(() => expect(state.toast.success).toHaveBeenCalledWith("Claude Code will wait for an account to come back"));
  });

  it("shows what the rule holds, and says why it cannot be chosen before the harness has a rule", async () => {
    answer(poolView({ rule: null, onLimit: "fallover" }));
    open();
    const wait = await screen.findByRole("radio", { name: "Wait" });
    expect((wait as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/Choose a model for Claude Code below first/)).toBeTruthy();
    fireEvent.click(wait);
    expect(state.routing.setTable).not.toHaveBeenCalled();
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
  it("saves a changed chain into the same rule and keeps its limit option", async () => {
    state.routing.getTable.mockResolvedValue({ rules: [{ ...RULE, onLimit: "wait" }] });
    answer(poolView({ rule: { ...RULE, onLimit: "wait" }, onLimit: "wait" }));
    open();
    await screen.findByText("anthropic/claude-opus-5-5[high]");
    fireEvent.click(screen.getByRole("button", { name: "add haiku" }));
    fireEvent.click(screen.getByRole("button", { name: "apply" }));
    await waitFor(() => expect(state.routing.setTable).toHaveBeenCalledTimes(1));
    expect(state.routing.setTable.mock.calls[0][0]).toEqual({
      rules: [{ ...RULE, onLimit: "wait", use: { models: ["anthropic/claude-opus-5-5[high]", "anthropic/claude-haiku-5"] } }],
    });
  });

  it("reads a rule that picks its models by a list, and sends the operator to Advanced Routing to change it", async () => {
    answer(poolView({ rule: { ...RULE, use: { list: "main" } } }));
    open();
    expect(await screen.findByText(/takes its models from the list “main”/)).toBeTruthy();
    expect(screen.getByRole("link", { name: "Open Advanced Routing" }).getAttribute("href")).toBe("/admin/models/routing");
    expect(screen.queryByTestId("routing-list")).toBeNull();
  });
});

describe("reading", () => {
  it("says so, with a way to try again, when the first read fails", async () => {
    answer(new Error("The runtime did not answer"));
    open();
    expect(await screen.findByText("Claude Code could not be loaded")).toBeTruthy();
    expect(screen.getByText("The runtime did not answer")).toBeTruthy();
    answer(poolView());
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("work@example.com")).toBeTruthy();
  });

  it("has a tab for Claude Code and Codex, each its own address, and one for a harness the table has a rule for", async () => {
    state.routing.getTable.mockResolvedValue({
      rules: [{ id: "harness-gemini", when: [{ provider: "scope", value: "harness:gemini" }], use: { models: ["google/gemini-3-pro"] } }],
    });
    answer(poolView());
    open("/admin/harnesses/codex");
    const codex = await screen.findByRole("link", { name: "Codex" });
    expect(codex.getAttribute("aria-current")).toBe("page");
    expect(screen.getByRole("link", { name: "Claude Code" }).getAttribute("href")).toBe("/admin/harnesses");
    expect(codex.getAttribute("href")).toBe("/admin/harnesses/codex");
    // jsdom measures no widths, so the strip folds a tab it has no room for into "More tabs".
    fireEvent.click(await screen.findByRole("button", { name: "More tabs" }));
    expect((await screen.findByRole("link", { name: "Gemini CLI" })).getAttribute("href")).toBe("/admin/harnesses/gemini");
  });
});
