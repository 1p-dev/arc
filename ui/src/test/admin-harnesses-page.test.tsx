/** @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  forgetHarnessPools,
  type HarnessPoolAddable,
  type HarnessPoolListEntry,
  type HarnessPoolView,
} from "@/gateway/harnessPool";
import type { RoutingRule } from "@/gateway/routing";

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

const entry = (profileId: string, patch: Partial<HarnessPoolListEntry> = {}): HarnessPoolListEntry => ({
  profileId,
  provider: "anthropic",
  phrase: "in_your_plan",
  canBill: false,
  family: false,
  served: true,
  state: "ready",
  ...patch,
});
const addable = (profileId: string, patch: Partial<HarnessPoolAddable> = {}): HarnessPoolAddable => ({
  profileId,
  provider: "anthropic",
  phrase: "in_your_plan",
  canBill: false,
  served: true,
  ...patch,
});

const WORK = entry("anthropic:work", { label: "work@example.com", family: true });
const SPARE = entry("anthropic:spare", {
  label: "Spare key",
  phrase: "pay_per_use",
  canBill: true,
  yes: { at: Date.UTC(2026, 10, 16, 9, 0, 0), via: "page", phrase: "pay_per_use" },
  state: "cooling",
  restingUntil: NOW + 164 * MIN,
  reason: "weekly-limit",
});

function poolView(patch: Partial<HarnessPoolView> = {}): HarnessPoolView {
  return {
    harness: "claude",
    scope: "harness:claude",
    profile: "claude-code",
    rule: RULE,
    onLimit: "fallover",
    list: [WORK, SPARE],
    addable: [
      addable("anthropic:seat", { label: "Team seat" }),
      addable("anthropic:newkey", { label: "New key", phrase: "pay_per_use", canBill: true }),
      addable("openai:key", { provider: "openai", label: "OpenAI key", phrase: "pay_per_use", canBill: true, served: false }),
    ],
    pools: [
      {
        provider: "anthropic",
        accounts: [
          { profileId: "anthropic:work", label: "work@example.com", canBill: false },
          { profileId: "anthropic:spare", label: "Spare key", canBill: true, restingUntil: NOW + 164 * MIN, reason: "weekly-limit" },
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

const POOL_WRITES = ["harnesses.pool.add", "harnesses.pool.remove", "harnesses.pool.order"];

/**
 * The runtime's answers: the pool per harness, and the writes that succeed unless `refuse` names a refusal for one
 * method. An order or a remove changes what the next `harnesses.pool.get` answers, as the runtime's list does; each
 * write answers the list it now holds (ids and billing only).
 */
function answer(
  view: HarnessPoolView | ((harness: string) => HarnessPoolView) | Error,
  refuse: Partial<Record<string, { code?: string; phrase?: string; message: string }>> = {},
) {
  const base = (harness: string) => (view instanceof Error ? undefined : typeof view === "function" ? view(harness) : view);
  // The ids the runtime holds once a write has changed the list; until then, the list as given.
  let held: string[] | null = null;
  const shown = (harness: string) => {
    const one = base(harness);
    return one && held ? { ...one, list: held.flatMap((id) => one.list.find((entry) => entry.profileId === id) ?? []) } : one;
  };
  state.gateway.request.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
    if (method === "harnesses.pool.get") {
      if (view instanceof Error) return { ok: false, error: { message: view.message } };
      return { ok: true, payload: shown(String(params?.harness)) };
    }
    if (method === "cooldowns.clear") return { ok: true, payload: {} };
    if (method === "harnesses.settings.set") return { ok: true, payload: { ok: true } };
    if (method === "routing.profiles.set") return { ok: true, payload: { profile: { id: params?.id } } };
    if (method === "routing.profiles.list") return { ok: true, payload: { profiles: PROFILES } };
    if (POOL_WRITES.includes(method)) {
      const refusal = refuse[method];
      if (refusal) {
        return { ok: false, payload: { code: refusal.code, phrase: refusal.phrase }, error: { code: "INVALID_REQUEST", message: refusal.message } };
      }
      const now = (shown(String(params?.harness))?.list ?? []).map((entry) => entry.profileId);
      if (method === "harnesses.pool.order") held = params?.order as string[];
      else if (method === "harnesses.pool.remove") held = now.filter((id) => id !== params?.profileId);
      return {
        ok: true,
        payload: { ok: true, harness: params?.harness, changed: true, list: (held ?? now).map((profileId) => ({ profileId })) },
      };
    }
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
const profileWrites = () => state.gateway.request.mock.calls.filter(([method]) => method === "routing.profiles.set");
const NO_USES = { harnessAgents: [], agents: [], rules: [], default: false };
const PROFILES = [
  { id: "claude-code", label: "Claude Code", harness: "claude", models: ["anthropic/claude-opus-5-5"], onLimit: "fallover", followsCatalogue: true, usedBy: { ...NO_USES, harnessAgents: ["claude"] } },
  { id: "gpt-coding", label: "GPT for code", models: ["openai-codex/gpt-6.2-sol"], onLimit: "wait", usedBy: { ...NO_USES, harnessAgents: ["robin"] } },
  { id: "spare", label: "Spare", models: ["openrouter/z-ai/glm-5"], onLimit: "fallover", usedBy: NO_USES },
];
const writes = () => state.gateway.request.mock.calls.filter(([method]) => POOL_WRITES.includes(method as string));
const rowOf = (text: string) => screen.getByText(text).closest('[role="listitem"]') as HTMLElement;

beforeEach(() => {
  // Radix opens a menu on a pointer press, and jsdom has no PointerEvent.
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

describe("the list", () => {
  it("shows the accounts in the list's order, each with how it bills, where it stands and why it is there", async () => {
    answer(poolView());
    open();
    await screen.findByText("Spare key");
    expect(screen.getByText("Accounts are tried in this order, top first. A cooling one is tried last until it is back.")).toBeTruthy();
    const work = rowOf("work@example.com");
    expect(within(work).getByText("In your plan")).toBeTruthy();
    expect(within(work).getByText(/^Ready\b/)).toBeTruthy();
    // A plan account of the harness's own family says why it is there without being added.
    expect(within(work).getByText("Joined by itself")).toBeTruthy();
    expect(within(work).getByText(/1 session on it/)).toBeTruthy();
    const spare = rowOf("Spare key");
    expect(within(spare).getByText("Pay per use")).toBeTruthy();
    expect(within(spare).getByText(/^Cooling 2h 44m$/)).toBeTruthy();
    expect(within(spare).getByText(/Weekly usage limit reached\. Back .* Tried last until it is back\./)).toBeTruthy();
    // The operator's yes is kept with an account that bills, and the row says so.
    expect(within(spare).getByText(/You allowed it on /)).toBeTruthy();
    const order = screen.getAllByRole("listitem").map((item) => item.getAttribute("data-routing-row"));
    expect(order.slice(0, 2)).toEqual(["anthropic:work", "anthropic:spare"]);
    expect(document.querySelector("[data-section-count]")?.textContent).toBe("2 accounts, 1 cooling");
  });

  it("links to Accounts for connecting, renaming and turning off, which the list does not do", async () => {
    answer(poolView());
    open();
    const link = await screen.findByRole("link", { name: "Connect or rename accounts" });
    expect(link.getAttribute("href")).toBe("/admin/accounts");
    expect(link.getAttribute("title")).toMatch(/connected, renamed and turned off/);
    expect(screen.queryByRole("link", { name: "Manage accounts" })).toBeNull();
  });

  it("says each state in its own words: turned off, signed out, and held for the operator's OK, with what mends it", async () => {
    answer(
      poolView({
        list: [
          WORK,
          entry("anthropic:off", { label: "Old seat", state: "parked" }),
          entry("anthropic:out", { label: "Lapsed seat", state: "signed-out" }),
          entry("anthropic:held", { label: "Held key", phrase: "pay_per_use", canBill: true, needsOk: true, state: "needs-ok" }),
        ],
      }),
    );
    open();
    await screen.findByText("Old seat");
    expect(within(rowOf("Old seat")).getByText("Turned off")).toBeTruthy();
    expect(within(rowOf("Old seat")).getByText(/Turned off on Accounts, so Arc skips it/)).toBeTruthy();
    expect(within(rowOf("Lapsed seat")).getByText("Signed out")).toBeTruthy();
    expect(within(rowOf("Lapsed seat")).getByRole("link", { name: "Open Accounts" }).getAttribute("href")).toBe("/admin/accounts");
    const held = rowOf("Held key");
    expect(within(held).getByText("Needs your OK")).toBeTruthy();
    expect(within(held).getByText("Pay per use")).toBeTruthy();
    expect(within(held).getByRole("button", { name: "Allow Held key" })).toBeTruthy();
    // No yes is drawn for an account that is waiting for one.
    expect(within(held).queryByText(/You allowed it/)).toBeNull();
  });

  it("says plainly when the harness's models do not come from an account's provider", async () => {
    answer(poolView({ list: [WORK, entry("openai:key", { provider: "openai", label: "OpenAI key", phrase: "pay_per_use", canBill: true, served: false })] }));
    open();
    await screen.findByText("OpenAI key");
    expect(within(rowOf("OpenAI key")).getByText(/Claude Code's models do not come from OpenAI, so it serves nothing until you choose one of OpenAI's models in Model\./)).toBeTruthy();
    expect(within(rowOf("work@example.com")).queryByText(/models do not come from/)).toBeNull();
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
    answer(poolView({ list: [entry("anthropic:flaky", { label: "Flaky", state: "cooling", restingUntil: NOW + 5 * MIN })] }));
    open();
    await screen.findByText("Flaky");
    const row = rowOf("Flaky");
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
    answer(poolView({ list: [entry("anthropic:a", { label: "Old", state: "cooling", restingUntil: NOW - MIN })] }));
    open();
    await screen.findByText("Old");
    const row = rowOf("Old");
    expect(within(row).getByText(/^Ready\b/)).toBeTruthy();
    expect(screen.queryByText(/^Cooling/)).toBeNull();
  });

  it("says so when the harness has no accounts, with Add account when there is one to add and the way to Accounts when not", async () => {
    answer(poolView({ harness: "codex", scope: "harness:codex", rule: null, list: [], addable: [addable("openai-codex:main", { provider: "openai-codex" })], pools: [], sessions: [] }));
    open("/admin/harnesses/codex");
    expect(await screen.findByText("Codex has no accounts to run on")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Add account" })).toBeTruthy();
    expect(screen.getByText("No Codex sessions yet")).toBeTruthy();
    expect(poolCalls()[0][1]).toEqual({ harness: "codex" });
    cleanup();
    answer(poolView({ harness: "codex", scope: "harness:codex", rule: null, list: [], addable: [], pools: [], sessions: [] }));
    open("/admin/harnesses/codex");
    expect((await screen.findByRole("link", { name: "Open Accounts" })).getAttribute("href")).toBe("/admin/accounts");
    expect(screen.queryByRole("button", { name: "Add account" })).toBeNull();
  });
});

describe("adding an account", () => {
  async function pick(name: RegExp) {
    fireEvent.click(await screen.findByRole("button", { name: "Add account" }));
    fireEvent.click(await screen.findByRole("button", { name }));
  }

  it("offers every account not in the list, any provider's, each with how it bills and a line when its provider is not the harness's", async () => {
    answer(poolView());
    open();
    fireEvent.click(await screen.findByRole("button", { name: "Add account" }));
    const picker = await screen.findByRole("list", { name: "Accounts that can be added to Claude Code" });
    const items = within(picker).getAllByRole("listitem");
    // The ones that cannot bill come first.
    expect(items.map((item) => item.textContent)).toEqual([
      expect.stringContaining("Team seat"),
      expect.stringContaining("New key"),
      expect.stringContaining("OpenAI key"),
    ]);
    expect(within(items[0]).getByText("In your plan")).toBeTruthy();
    expect(within(items[1]).getByText("Pay per use")).toBeTruthy();
    expect(within(items[2]).getByText(/Serves nothing until you choose one of OpenAI's models/)).toBeTruthy();
  });

  it("adds an account that cannot bill at once, to the end, with the phrase it showed, and reads the list again", async () => {
    answer(poolView());
    open();
    await pick(/Team seat/);
    await waitFor(() => expect(writes()).toHaveLength(1));
    expect(writes()[0]).toEqual(["harnesses.pool.add", { harness: "claude", profileId: "anthropic:seat", phrase: "in_your_plan" }]);
    expect(screen.queryByRole("alertdialog")).toBeNull();
    await waitFor(() => expect(state.toast.success).toHaveBeenCalledWith("Team seat is in Claude Code's accounts."));
    await waitFor(() => expect(poolCalls().length).toBeGreaterThan(1));
  });

  it("asks first for an account that bills, in the ask-once dialog, and sends nothing until the operator says yes", async () => {
    answer(poolView());
    open();
    await pick(/New key/);
    const dialog = await screen.findByRole("alertdialog");
    expect(within(dialog).getByText("Let Claude Code use this account by itself?")).toBeTruthy();
    expect(within(dialog).getByText(/Claude bills for this\. Once it is in Claude Code's accounts, Arc may use it without asking, and each use is charged to you\./)).toBeTruthy();
    expect(within(dialog).getByText("Pay per use")).toBeTruthy();
    expect(writes()).toHaveLength(0);
    // No leaves it out: nothing was sent.
    fireEvent.click(within(dialog).getByRole("button", { name: "Not now" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(writes()).toHaveLength(0);
    await pick(/New key/);
    fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Add to Claude Code" }));
    await waitFor(() => expect(writes()).toHaveLength(1));
    expect(writes()[0]).toEqual(["harnesses.pool.add", { harness: "claude", profileId: "anthropic:newkey", phrase: "pay_per_use" }]);
  });

  it("reads the list again and asks again, with how it bills now, when the account bills another way by the time of the yes", async () => {
    answer(poolView(), { "harnesses.pool.add": { code: "changed", phrase: "plan_can_cost_extra", message: "bills another way" } });
    open();
    await pick(/New key/);
    fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Add to Claude Code" }));
    await waitFor(() =>
      expect(state.toast.error).toHaveBeenCalledWith("New key bills another way now. Check the new terms before you allow it."),
    );
    await waitFor(() => expect(poolCalls().length).toBeGreaterThan(1));
    // The dialog is open again, for the terms it holds now, and nothing more was sent.
    const again = await screen.findByRole("alertdialog");
    expect(within(again).getByText("Plan, can cost extra")).toBeTruthy();
    expect(writes()).toHaveLength(1);
    expect(state.toast.success).not.toHaveBeenCalled();
  });

  it("closes the dialog on Escape and sends nothing", async () => {
    answer(poolView());
    open();
    await pick(/New key/);
    const dialog = await screen.findByRole("alertdialog");
    fireEvent.keyDown(dialog, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(writes()).toHaveLength(0);
  });

  it("says why when the runtime refuses an add, and says nothing was added", async () => {
    answer(poolView(), { "harnesses.pool.add": { message: "There is no account anthropic:seat." } });
    open();
    await pick(/Team seat/);
    await waitFor(() =>
      expect(state.toast.error).toHaveBeenCalledWith("Couldn't add Team seat to Claude Code's accounts: There is no account anthropic:seat."),
    );
    expect(state.toast.success).not.toHaveBeenCalled();
  });

  it("allows an account held for the operator's OK through the same dialog, and adds it where it stands", async () => {
    const held = entry("anthropic:held", { label: "Held key", phrase: "pay_per_use", canBill: true, needsOk: true, state: "needs-ok" });
    answer(poolView({ list: [WORK, held] }));
    open();
    fireEvent.click(await screen.findByRole("button", { name: "Allow Held key" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(within(dialog).getByText(/bills for this/)).toBeTruthy();
    expect(writes()).toHaveLength(0);
    fireEvent.click(within(dialog).getByRole("button", { name: "Add to Claude Code" }));
    await waitFor(() => expect(writes()).toHaveLength(1));
    // No place: it stays where it is.
    expect(writes()[0]).toEqual(["harnesses.pool.add", { harness: "claude", profileId: "anthropic:held", phrase: "pay_per_use" }]);
  });

  it("says so when every connected account is already in the list", async () => {
    answer(poolView({ addable: [] }));
    open();
    fireEvent.click(await screen.findByRole("button", { name: "Add account" }));
    expect(await screen.findByText(/Every account you have connected is already in Claude Code's list\./)).toBeTruthy();
  });
});

describe("taking an account out and reordering", () => {
  it("removes from the row's menu by profile id, says it stays out until added back, and reads the list again", async () => {
    answer(poolView());
    open();
    await screen.findByText("work@example.com");
    fireEvent.pointerDown(screen.getByRole("button", { name: "Options for work@example.com" }), { button: 0, ctrlKey: false });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Remove from Claude Code" }));
    await waitFor(() => expect(writes()).toHaveLength(1));
    expect(writes()[0]).toEqual(["harnesses.pool.remove", { harness: "claude", profileId: "anthropic:work" }]);
    await waitFor(() =>
      expect(state.toast.success).toHaveBeenCalledWith("work@example.com is out of Claude Code's accounts. It stays out until you add it back."),
    );
    // The list is read again, and the account is gone from it.
    await waitFor(() => expect(screen.queryByText("work@example.com")).toBeNull());
    expect(screen.getByText("Spare key")).toBeTruthy();
  });

  it("sends the whole order on a move, shows it at once, and keeps it once the runtime has answered", async () => {
    answer(poolView());
    open();
    await screen.findByText("work@example.com");
    fireEvent.keyDown(screen.getByLabelText("Reorder work@example.com, or press for options"), { key: "ArrowDown", altKey: true });
    await waitFor(() => expect(writes()).toHaveLength(1));
    expect(writes()[0]).toEqual(["harnesses.pool.order", { harness: "claude", order: ["anthropic:spare", "anthropic:work"] }]);
    // And once the pool has been read again, the order is the runtime's: it did not snap back.
    await waitFor(() => expect(poolCalls().length).toBeGreaterThan(1));
    // Let the read's answer land and the page drop its own held order.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 60));
    });
    expect(screen.getAllByRole("listitem").map((item) => item.getAttribute("data-routing-row")).slice(0, 2)).toEqual([
      "anthropic:spare",
      "anthropic:work",
    ]);
  });

  it("puts the order back with a toast when the runtime refuses it", async () => {
    answer(poolView(), { "harnesses.pool.order": { code: "invalid", message: "Not in the list: anthropic:gone." } });
    open();
    await screen.findByText("work@example.com");
    fireEvent.keyDown(screen.getByLabelText("Reorder work@example.com, or press for options"), { key: "ArrowDown", altKey: true });
    await waitFor(() =>
      expect(state.toast.error).toHaveBeenCalledWith("Couldn't change the order of Claude Code's accounts: Not in the list: anthropic:gone."),
    );
    await waitFor(() =>
      expect(screen.getAllByRole("listitem").map((item) => item.getAttribute("data-routing-row")).slice(0, 2)).toEqual([
        "anthropic:work",
        "anthropic:spare",
      ]),
    );
    // The list is read again, so the next drag is not refused for the same stale reason.
    await waitFor(() => expect(poolCalls().length).toBeGreaterThan(1));
  });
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
      rules: [{ id: "harness-aider", when: [{ provider: "scope", value: "harness:aider" }], use: { models: ["google/gemini-3-pro"] } }],
    });
    answer(poolView());
    open("/admin/harnesses/codex");
    const codex = await screen.findByRole("link", { name: "Codex" });
    expect(codex.getAttribute("aria-current")).toBe("page");
    expect(screen.getByRole("link", { name: "Claude Code" }).getAttribute("href")).toBe("/admin/harnesses");
    expect(codex.getAttribute("href")).toBe("/admin/harnesses/codex");
    // jsdom measures no widths, so the strip folds a tab it has no room for into "More tabs".
    fireEvent.click(await screen.findByRole("button", { name: "More tabs" }));
    // Gemini CLI is always a tab now (it runs only on its list); a harness only the table names follows the standing ones.
    expect((await screen.findByRole("link", { name: "aider" })).getAttribute("href")).toBe("/admin/harnesses/aider");
    expect(screen.getByRole("link", { name: "Gemini CLI" }).getAttribute("href")).toBe("/admin/harnesses/gemini");
  });
});

// The Profiles tab (lane W): every routing profile, each harness's own first, opening its harness's tab; the custom
// ones edited, made and deleted here through the routing profile calls, and one in use not deleted.
describe("the Profiles tab", () => {
  it("lists each harness's own profile with a way to its tab, and the custom ones with who uses them", async () => {
    answer(poolView());
    open("/admin/harnesses/profiles");
    expect(await screen.findByText("GPT for code")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Profiles" }).getAttribute("aria-current")).toBe("page");
    expect(screen.getByRole("link", { name: "Edit on its tab" }).getAttribute("href")).toBe("/admin/harnesses");
    expect(screen.getByText(/Used by 1 agent/, { selector: "[data-profile='gpt-coding'] p" })).toBeTruthy();
    expect((screen.getByRole("button", { name: "Delete GPT for code" }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "Delete Spare" }) as HTMLButtonElement).disabled).toBe(false);
    expect(poolCalls()).toHaveLength(0);
    // Live check of lane W on host.example.com: one profile read "1 profiles".
    expect(screen.getByRole("region", { name: "Each harness's own" }).textContent).toContain("1 profile");
    expect(screen.getByRole("region", { name: "Each harness's own" }).textContent).not.toContain("1 profiles");
    expect(screen.getByRole("region", { name: "Your profiles" }).textContent).toContain("2 profiles");
  });

  it("makes a new profile from its name, with the models chosen, through routing.profiles.set", async () => {
    answer(poolView());
    open("/admin/harnesses/profiles");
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

// A-1125-41a (Frank, 25 Nov 2026): reporting to the maker, on the harness page, off by default for every harness.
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
    expect(row.textContent).toContain("DISABLE_TELEMETRY=1");
    expect(row.textContent).toContain("auto-update");
    expect(row.textContent).toContain("Pro, Max or Ultra");
    expect(row.textContent).toContain("Off by default.");
    expect(within(row).queryByRole("button", { name: "Use default" })).toBeNull();
    const connectors = await rowNamed("Load my claude.ai connectors");
    expect(within(connectors).getByRole("switch")).toHaveAttribute("aria-checked", "false");
    expect(connectors.textContent).toContain("ENABLE_CLAUDEAI_MCP_SERVERS=false");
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
    answer(poolView({ harness: "opencode", settings: { maker: "OpenCode", noReporting: "OpenCode sends no usage reports of its own." } }));
    open("/admin/harnesses/opencode");
    const row = await rowNamed("Reporting to OpenCode");
    expect(row.textContent).toContain("OpenCode sends no usage reports of its own.");
    expect(within(row).queryByRole("switch")).toBeNull();
  });
});

describe("Router-derived accounts in Harnesses list and Add account picker", () => {
  it("renders upstream service logo, <Service> · via CLIProxyAPI, plan, email, and router states in the list", async () => {
    answer(
      poolView({
        list: [
          entry("cliproxy:a1", {
            provider: "cliproxy",
            label: "Frank",
            email: "frank@example.com",
            family: true,
            served: true,
            state: "ready",
            routerAccount: {
              prefix: "a1",
              type: "claude",
              plan: "max",
              email: "frank@example.com",
              routerLabel: "CLIProxyAPI",
            },
          }),
          entry("cliproxy:a3", {
            provider: "cliproxy",
            label: "Paused Claude",
            served: false,
            state: "ready",
            routerAccount: {
              prefix: "a3",
              type: "claude",
              routerLabel: "CLIProxyAPI",
              disabledInRouter: true,
            },
          }),
          entry("cliproxy:a4", {
            provider: "cliproxy",
            label: "No Models",
            served: false,
            state: "ready",
            routerAccount: {
              prefix: "a4",
              type: "claude",
              routerLabel: "CLIProxyAPI",
              notServing: true,
            },
          }),
          entry("cliproxy:a5", {
            provider: "cliproxy",
            label: "Offline Router",
            served: true,
            state: "ready",
            routerAccount: {
              prefix: "a5",
              type: "claude",
              routerLabel: "CLIProxyAPI",
              routerDown: true,
            },
          }),
          entry("cliproxy:a6", {
            provider: "cliproxy",
            label: "SENT",
            served: false,
            state: "ready",
            routerAccount: {
              prefix: "a6",
              type: "codex",
              plan: "plus",
              routerLabel: "CLIProxyAPI",
            },
          }),
        ],
      }),
    );
    open();

    const frankRow = await screen.findByText("Frank");
    const frankItem = frankRow.closest("[data-routing-row]") as HTMLElement;
    expect(frankItem.textContent).toContain("via CLIProxyAPI");
    expect(frankItem.textContent).toContain("Claude Max");
    expect(frankItem.textContent).toContain("frank@example.com");
    expect(frankItem.querySelector("[data-pool-not-served]")).toBeNull();

    const offItem = screen.getByText("Paused Claude").closest("[data-routing-row]") as HTMLElement;
    expect(offItem.textContent).toContain("Off in router");
    expect(offItem.textContent).toContain("Turned off in CLIProxyAPI — skipped until enabled there.");

    const unavailableItem = screen.getByText("No Models").closest("[data-routing-row]") as HTMLElement;
    expect(unavailableItem.textContent).toContain("Unavailable");
    expect(unavailableItem.textContent).toContain("CLIProxyAPI lists no models for this account right now.");

    const offlineItem = screen.getByText("Offline Router").closest("[data-routing-row]") as HTMLElement;
    expect(offlineItem.textContent).toContain("Router offline");
    expect(offlineItem.textContent).toContain("CLIProxyAPI is unreachable right now; Arc uses other accounts in this list.");

    const mismatchItem = screen.getByText("SENT").closest("[data-routing-row]") as HTMLElement;
    expect(mismatchItem.textContent).toContain("ChatGPT Plus");
    expect(mismatchItem.querySelector("[data-pool-not-served]")?.textContent).toContain("via CLIProxyAPI");
  });

  it("sorts served accounts first within each billing group in Add account, shows email/plan, and uses <Service> via CLIProxyAPI in BillingConfirmDialog", async () => {
    answer(
      poolView({
        list: [WORK],
        addable: [
          addable("cliproxy:a2", {
            provider: "cliproxy",
            label: "D1",
            email: "d1@example.com",
            phrase: "in_your_plan",
            canBill: false,
            served: false,
            routerAccount: {
              prefix: "a2",
              type: "antigravity",
              email: "d1@example.com",
              routerLabel: "CLIProxyAPI",
            },
          }),
          addable("cliproxy:a1", {
            provider: "cliproxy",
            label: "Frank",
            email: "frank@example.com",
            phrase: "in_your_plan",
            canBill: false,
            served: true,
            routerAccount: {
              prefix: "a1",
              type: "claude",
              plan: "max",
              email: "frank@example.com",
              routerLabel: "CLIProxyAPI",
            },
          }),
          addable("cliproxy:a9", {
            provider: "cliproxy",
            label: "Router Claude Key",
            phrase: "pay_per_use",
            canBill: true,
            served: true,
            routerAccount: {
              prefix: "a9",
              type: "claude",
              routerLabel: "CLIProxyAPI",
            },
          }),
        ],
      }),
    );
    open();
    fireEvent.click(await screen.findByRole("button", { name: /Add account/i }));

    const buttons = await screen.findAllByRole("button", { name: /via CLIProxyAPI/i });
    expect(buttons.map((b) => b.getAttribute("data-pool-addable"))).toEqual([
      "cliproxy:a1",
      "cliproxy:a2",
      "cliproxy:a9",
    ]);

    const a1Btn = buttons[0];
    expect(a1Btn.textContent).toContain("Frank");
    expect(a1Btn.textContent).toContain("via CLIProxyAPI");
    expect(a1Btn.textContent).toContain("Claude Max");
    expect(a1Btn.textContent).toContain("frank@example.com");
    expect(a1Btn.querySelector("[data-pool-not-served]")).toBeNull();

    const a2Btn = buttons[1];
    expect(a2Btn.textContent).toContain("Antigravity · via CLIProxyAPI");
    expect(a2Btn.textContent).toContain("d1@example.com");
    expect(a2Btn.querySelector("[data-pool-not-served]")?.textContent).toContain("matching model");

    // Clicking the billable router account opens BillingConfirmDialog with "<Service> via CLIProxyAPI".
    fireEvent.click(buttons[2]);
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog.textContent).toMatch(/(Claude Code|Claude) via CLIProxyAPI bills for this\./);
  });
});
