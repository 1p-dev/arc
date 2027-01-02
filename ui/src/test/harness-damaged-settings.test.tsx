/** @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { forgetHarnessPools, type HarnessPoolView } from "@/gateway/harnessPool";

const state = vi.hoisted(() => ({
  gateway: {
    httpBaseUrl: "https://arc.example.test",
    request: vi.fn(async (_method: string, _params?: Record<string, unknown>): Promise<unknown> => ({ ok: false })),
    on: vi.fn((_event: string, _handler: () => void) => () => {}),
  },
  routing: {
    getTable: vi.fn(async () => ({ rules: [] })),
    setTable: vi.fn(async () => ({ diagnostics: [] })),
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
vi.mock("@/monitors/hooks", () => ({
  useConnectedModels: () => ({ models: [], providers: [], loading: false, error: null }),
}));
vi.mock("@/components/ModelRoutingEditor", () => ({ ModelRoutingEditor: () => <div data-testid="routing-list" /> }));
vi.mock("@/site-assist/SiteAssistContext", () => ({
  useAssistDefinition: vi.fn(),
  useSiteAssist: () => ({ openWithPrompt: vi.fn(), activeDefinition: null }),
  useOptionalSiteAssist: () => null,
}));
vi.mock("@/site-assist/AssistPrompt", () => ({ AssistExplainButton: () => null }));
vi.mock("@/components/ProviderLogo", () => ({ ProviderLogo: () => null }));
vi.mock("sonner", () => ({ toast: state.toast }));

import AdminHarnesses from "@/pages/admin/AdminHarnesses";
import { countHarnessWarnings, HarnessesOverviewTab } from "@/pages/admin/harnesses/HarnessesOverviewTab";

const NOW = Date.UTC(2026, 11, 23, 6, 0, 0);
const NO_POOL = "unless a pool is set on the chat, its agent or its project";

const off = { on: false, source: "default", switches: "", sources: [] } as const;

/** The harness once its settings read well: nothing in it is on its default, so a default shown is a wrong one. */
const HEALTHY: HarnessPoolView = {
  harness: "claude",
  scope: "harness:claude",
  storedSettings: { state: "ok" },
  transportMode: "endpoint-routed",
  poolId: "work",
  poolName: "Work Pool",
  routingProfile: "fast-code",
  profile: "claude-code",
  rule: {
    id: "harness-claude",
    enabled: true,
    when: [{ provider: "scope", value: "harness:claude" }],
    use: { models: ["anthropic/claude-opus-5-5"] },
  },
  onLimit: "fallover",
  readyAccounts: [{ profileId: "anthropic:one", provider: "anthropic", label: "First account", state: "ready" }],
  list: [],
  pools: [],
  sessions: [
    {
      sessionKey: "agent:claude:acp:abc123",
      label: "Opening hours page",
      state: "idle",
      mode: "persistent",
      liveTurn: false,
      lastActivityAt: NOW - 60_000,
      accounts: [{ provider: "anthropic", profileId: "anthropic:one" }],
    },
  ],
  olderSessions: { total: 0 },
  settings: {
    maker: "Anthropic",
    reporting: { on: true, source: "chosen", choice: "on", switches: "", sources: [] },
    connectors: { on: true, source: "chosen", choice: "on", service: "claude.ai", switches: "", doc: "" },
  },
  now: NOW,
};

/** As the runtime answers while the settings can't be read: no pool, and defaults for everything in them. */
const FAULTY: HarnessPoolView = {
  ...HEALTHY,
  poolId: undefined,
  poolName: undefined,
  routingProfile: "claude-code",
  settings: {
    maker: "Anthropic",
    reporting: { ...off, sources: [] },
    connectors: { on: false, source: "default", service: "claude.ai", switches: "", doc: "" },
  },
};
const ALL_DAMAGED: HarnessPoolView = { ...FAULTY, storedSettings: { state: "damaged", resetKeeps: "nothing" } };
const POOL_DAMAGED: HarnessPoolView = { ...FAULTY, storedSettings: { state: "damaged", resetKeeps: "rest" } };
const UNREADABLE: HarnessPoolView = { ...FAULTY, storedSettings: { state: "unavailable" } };

const AGY_DAMAGED: HarnessPoolView = {
  ...FAULTY,
  harness: "antigravity",
  scope: "harness:antigravity",
  storedSettings: { state: "damaged", resetKeeps: "nothing" },
  transportMode: "machine-signed-in",
  routingProfile: undefined,
  profile: undefined,
  rule: null,
  readyAccounts: undefined,
  quotaHold: { thresholdPercent: 3, defaultPercent: 3 },
  machines: [
    {
      nodeId: "node-1",
      name: "Work PC",
      displayName: "Work PC",
      online: true,
      signedIn: true,
      quotaState: "healthy",
      activeSessions: 0,
      staleSessions: 0,
    },
  ],
  sessions: [
    {
      ...HEALTHY.sessions[0],
      sessionKey: "agent:agy:acp:def456",
      machine: { nodeId: "node-1", name: "Work PC", account: "someone@example.com" },
      accounts: [],
    },
  ],
  settings: { maker: "Google", reporting: { ...off, sources: [] } },
};

const pool = (id: string, name: string) => ({
  id,
  name,
  isDefault: id === "default",
  accountOrder: ["anthropic:one"],
  strategy: { kind: "inherit" },
  accountCount: 1,
  readyCount: 1,
});
const profile = (id: string, label: string) => ({
  id,
  label,
  models: ["anthropic/claude-opus-5-5"],
  onLimit: "fallover",
  usedBy: { harnessAgents: [], agents: [], rules: [], default: false },
});

type Answer = { ok: true; payload: unknown } | { ok: false; error: { message: string; details?: { code: string } } };

/** What `harnesses.pool.get` answers now, by harness; a test changes it to stand for what a reset wrote. */
let views: Record<string, HarnessPoolView>;
let onReset: () => Answer | Promise<Answer>;
let poolsAnswer: () => Answer;
/** A harness whose read fails while the others answer. */
let failingHarness: string | null;

const listPools = (): Answer => ({
  ok: true,
  payload: { defaultPoolId: "default", pools: [pool("default", "Default Pool"), pool("work", "Work Pool")] },
});

const calls = (method: string) =>
  state.gateway.request.mock.calls.filter(([name]) => name === method).map(([, params]) => params);
const reads = () => calls("harnesses.pool.get").length;
const resets = () => calls("harnesses.settings.reset");

function open(path = "/admin/harnesses/claude") {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <AdminHarnesses />
    </MemoryRouter>,
  );
}

const find = <T extends HTMLElement>(selector: string) =>
  waitFor(() => {
    const element = document.querySelector<T>(selector);
    expect(element, selector).not.toBeNull();
    return element as T;
  });
const findPoolChosen = (name: string) =>
  waitFor(() => expect(document.querySelector("[data-harness-pool-select]")?.textContent).toContain(name));
const damagedNotice = () => find("[data-harness-settings-damaged]");
const resetButton = () => find<HTMLButtonElement>("[data-harness-reset]");

async function choosePool(id: string) {
  const field = await find<HTMLButtonElement>("[data-harness-reset-pool-select]");
  await waitFor(() => expect(field).not.toBeDisabled());
  fireEvent.click(field);
  fireEvent.click(await find(`[data-pool-option="${id}"]`));
  const button = await resetButton();
  await waitFor(() => expect(button).not.toBeDisabled());
}

async function openConfirm(poolId?: string) {
  if (poolId) await choosePool(poolId);
  fireEvent.click(await resetButton());
  return screen.findByRole("alertdialog");
}

const lostLines = (dialog: HTMLElement) =>
  [...dialog.querySelectorAll("[data-harness-reset-lost] li")].map((line) => line.textContent);

/** The parts that would show a default, or an account that may not be the harness's, as if it were set. */
function expectNothingDamagedShown() {
  for (const part of ["pool-binding", "limit", "model", "reporting", "quota-hold-row"]) {
    expect(document.querySelector(`[data-harness-${part}]`), part).toBeNull();
  }
  for (const words of ["Default Pool", "First account", "someone@example.com", "Quota healthy", "No account yet"]) {
    expect(document.body.textContent).not.toContain(words);
  }
  expect(screen.getByText("Opening hours page")).toBeInTheDocument();
}

beforeEach(() => {
  forgetHarnessPools();
  views = { claude: ALL_DAMAGED };
  onReset = () => ({ ok: false, error: { message: "no answer set" } });
  poolsAnswer = listPools;
  failingHarness = null;
  state.toast.success.mockReset();
  state.toast.error.mockReset();
  state.gateway.on.mockClear();
  state.gateway.request.mockReset().mockImplementation(async (method, params) => {
    if (method === "harnesses.pool.get") {
      const harness = String(params?.harness);
      if (harness === failingHarness) return { ok: false, error: { message: "read failed" } };
      const transportMode = harness === "antigravity" ? "machine-signed-in" : "endpoint-routed";
      const healthy = { ...HEALTHY, harness, scope: `harness:${harness}`, transportMode };
      return { ok: true, payload: views[harness] ?? healthy };
    }
    if (method === "harnesses.settings.reset") return onReset();
    if (method === "pools.list") return poolsAnswer();
    if (method === "routing.profiles.list") {
      return {
        ok: true,
        payload: { profiles: [profile("claude-code", "Claude Code"), profile("fast-code", "Fast Code")] },
      };
    }
    return { ok: false, error: { message: `unknown method: ${method}` } };
  });
});

afterEach(() => cleanup());

describe("a harness whose saved settings are damaged", () => {
  it("says so, chooses no pool, and shows none of its settings as set", async () => {
    open();
    expect((await damagedNotice()).textContent).toBe(
      `Claude Code's saved settings are damagedChats of agents set up on Claude Code won't run on a coding harness until you choose a pool and reset, ${NO_POOL}. This page's other settings show again after that.`,
    );
    expect((await find("[data-harness-reset-pool-select]")).textContent).toBe("Choose a pool…");
    expect(await resetButton()).toBeDisabled();
    expect(document.body.textContent).toContain(
      "The pool you choose will pay for the chats described above. You'll see what is lost before anything changes.",
    );
    expect(document.body.textContent).toContain(
      "Claude Code runs through Arc's endpoint, using accounts from the pool that pays for each chat.",
    );
    expectNothingDamagedShown();
  });

  it("says the rest is kept when only its pool is damaged, and still shows no setting as set", async () => {
    views.claude = POOL_DAMAGED;
    open();
    expect((await damagedNotice()).textContent).toBe(
      `Claude Code's saved pool is damagedChats of agents set up on Claude Code won't run on a coding harness until you choose a pool and reset, ${NO_POOL}. Its other settings are kept, except any that can't be read. They show here again after that.`,
    );
    expect(document.body.textContent).toContain(
      "The pool you choose will pay for the chats described above. Claude Code's other settings are kept, except any that can't be read.",
    );
    expect((await find("[data-harness-reset-pool-select]")).textContent).toBe("Choose a pool…");
    expectNothingDamagedShown();
  });

  it("names the pool that will pay and everything that is lost, and changes nothing when cancelled", async () => {
    open();
    const dialog = await openConfirm("work");
    expect(within(dialog).getByRole("heading").textContent).toBe("Reset Claude Code and use Work Pool?");
    expect(dialog.textContent).toContain(
      "When no pool is set on the chat, its agent or its project, Work Pool will pay for chats of agents set up on Claude Code, except those on Arc, which use Default Pool.",
    );
    expect(lostLines(dialog)).toEqual([
      "Claude Code's own account list and its order",
      "Your approvals in that list for accounts that can add to a bill",
      "Its routing profile, which goes back to the built-in one",
      "Reporting and connectors, which go back to off",
    ]);
    expect(dialog.textContent).toContain(
      "Chats paid by Work Pool can use its accounts, including any you had taken out of Claude Code's own list.",
    );
    expect(dialog.textContent).toContain("This cannot be undone. Your accounts, pools and chats stay as they are.");
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(resets()).toEqual([]);
  });

  it("starts on Cancel, closes on Escape and goes back to Reset, changing nothing", async () => {
    open();
    const dialog = await openConfirm("work");
    await waitFor(() => expect(within(dialog).getByRole("button", { name: "Cancel" })).toHaveFocus());
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    const button = await resetButton();
    await waitFor(() => expect(button).toHaveFocus());
    expect(resets()).toEqual([]);
  });

  it("offers no pool while the pools can't be loaded, and lets the person try again", async () => {
    poolsAnswer = () => ({ ok: false, error: { message: "store is busy" } });
    open();
    const failed = await find("[data-harness-reset-pools-failed]");
    expect(await find("[data-harness-reset-pool-select]")).toBeDisabled();
    expect(await resetButton()).toBeDisabled();
    poolsAnswer = listPools;
    fireEvent.click(within(failed).getByRole("button", { name: "Try again" }));
    await choosePool("work");
    expect(document.querySelector("[data-harness-reset-pools-failed]")).toBeNull();
  });

  it.each([
    ["codex", { maker: "OpenAI", reporting: { ...off, sources: [] } }, ["Reporting, which goes back to off"]],
    ["opencode", { maker: "OpenCode", noReporting: "OpenCode sends no reports." }, []],
  ])("lists only what %s has", async (harness, settings, reportingLines) => {
    views[harness] = { ...ALL_DAMAGED, harness, scope: `harness:${harness}`, settings };
    open(`/admin/harnesses/${harness}`);
    expect(lostLines(await openConfirm("work")).slice(3)).toEqual(reportingLines);
  });

  it("resets to the pool chosen, then reads the settings again", async () => {
    onReset = () => {
      views.claude = { ...HEALTHY, routingProfile: "claude-code" };
      return { ok: true, payload: { ok: true, harness: "claude", poolId: "work", kept: "nothing" } };
    };
    open();
    const dialog = await openConfirm("work");
    fireEvent.click(within(dialog).getByRole("button", { name: "Reset and use Work Pool" }));
    await waitFor(() =>
      expect(state.toast.success).toHaveBeenCalledWith(
        "Claude Code now uses Work Pool. Its other settings are back on their defaults.",
      ),
    );
    expect(resets()).toEqual([{ harness: "claude", resetKeeps: "nothing", poolId: "work" }]);
    await findPoolChosen("Work Pool");
    expect(document.querySelector("[data-harness-settings-damaged]")).toBeNull();
  });

  it("brings the hidden settings back with their real values once only the pool was replaced", async () => {
    views.claude = POOL_DAMAGED;
    onReset = () => {
      views.claude = HEALTHY;
      return { ok: true, payload: { ok: true, harness: "claude", poolId: "work", kept: "rest" } };
    };
    open();
    const dialog = await openConfirm("work");
    expect(within(dialog).getByRole("heading").textContent).toBe("Use Work Pool for Claude Code?");
    expect(dialog.textContent).toContain("This replaces the damaged pool setting.");
    expect(dialog.textContent).toContain(
      "Claude Code's other settings stay as they are, except any that can't be read.",
    );
    expect(lostLines(dialog)).toEqual([]);
    fireEvent.click(within(dialog).getByRole("button", { name: "Use Work Pool" }));

    await waitFor(() =>
      expect(document.querySelector("[data-harness-profile-select]")?.textContent).toContain("Fast Code"),
    );
    for (const setting of ["reporting", "connectors"]) {
      expect(await find(`[data-harness-setting-switch="${setting}"]`)).toHaveAttribute("aria-checked", "true");
    }
    expect(document.querySelector("[data-harness-limit]")).not.toBeNull();
    expect(resets()).toEqual([{ harness: "claude", resetKeeps: "rest", poolId: "work" }]);
    expect(state.toast.success).toHaveBeenCalledWith(
      "Claude Code now uses Work Pool. Its other settings were kept, except any that couldn't be read.",
    );
  });

  it("names the Default Pool in the request when the person chooses it", async () => {
    onReset = () => ({ ok: true, payload: { ok: true, poolId: "default", kept: "nothing" } });
    open();
    const dialog = await openConfirm("default");
    // It pays for chats on Arc too, so there is no exception to name.
    expect(dialog.textContent).toContain(
      "Default Pool will pay for chats of agents set up on Claude Code, when no pool is set on the chat, its agent or its project.",
    );
    expect(dialog.textContent).not.toContain("on Arc");
    fireEvent.click(within(dialog).getByRole("button", { name: "Reset and use Default Pool" }));
    await waitFor(() => expect(resets()).toEqual([{ harness: "claude", resetKeeps: "nothing", poolId: "default" }]));
  });

  it("says what was really kept, not what was asked for", async () => {
    onReset = () => ({ ok: true, payload: { ok: true, poolId: "work", kept: "rest" } });
    open();
    const dialog = await openConfirm("work");
    fireEvent.click(within(dialog).getByRole("button", { name: "Reset and use Work Pool" }));
    await waitFor(() =>
      expect(state.toast.success).toHaveBeenCalledWith(
        "Claude Code now uses Work Pool. Its other settings were kept, except any that couldn't be read.",
      ),
    );
  });

  it("sends what the person confirmed, even when a later read says something else", async () => {
    views.claude = POOL_DAMAGED;
    open();
    const dialog = await openConfirm("work");
    views.claude = ALL_DAMAGED;
    const readAgain = state.gateway.on.mock.calls.filter(([event]) => event === "cooldowns.changed").at(-1)?.[1];
    await act(async () => readAgain?.());
    await find('[data-harness-settings-damaged="nothing"]');
    expect(within(dialog).getByRole("heading").textContent).toBe("Use Work Pool for Claude Code?");
    fireEvent.click(within(dialog).getByRole("button", { name: "Use Work Pool" }));
    await waitFor(() => expect(resets()).toEqual([{ harness: "claude", resetKeeps: "rest", poolId: "work" }]));
  });
});

describe("Antigravity, which has no pool", () => {
  beforeEach(() => {
    views.antigravity = AGY_DAMAGED;
  });

  it("offers the reset without a pool, and says what is lost and what can be used again", async () => {
    onReset = () => ({ ok: true, payload: { ok: true, harness: "antigravity", kept: "nothing" } });
    open("/admin/harnesses/antigravity");
    expect((await damagedNotice()).textContent).toBe(
      "Antigravity CLI's saved settings are damagedAntigravity CLI chats won't run until you reset these settings. They can't be shown or changed until then.Reset",
    );
    expect(document.querySelector("[data-harness-reset-pool-select]")).toBeNull();
    expect((await find('[data-harness-machine="node-1"]')).textContent).toContain("Signed in");
    expectNothingDamagedShown();

    const dialog = await openConfirm();
    expect(within(dialog).getByRole("heading").textContent).toBe("Reset Antigravity CLI's settings?");
    expect(lostLines(dialog)).toEqual([
      "Its own list of sign-ins and their order",
      "Reporting, which goes back to off",
      "The quota hold, which goes back to 3%, even if you had changed it or turned it off. New coders wait when that much of the quota is left",
    ]);
    expect(dialog.textContent).toContain("Sign-ins you took out can be used again until you take them out again.");
    fireEvent.click(within(dialog).getByRole("button", { name: "Reset settings" }));
    await waitFor(() => expect(resets()).toEqual([{ harness: "antigravity", resetKeeps: "nothing" }]));
    await waitFor(() =>
      expect(state.toast.success).toHaveBeenCalledWith(
        "Antigravity CLI's settings were reset. Its other settings are back on their defaults.",
      ),
    );
  });

  it("asks about the pool setting alone when that is all that is damaged", async () => {
    views.antigravity = { ...AGY_DAMAGED, storedSettings: { state: "damaged", resetKeeps: "rest" } };
    open("/admin/harnesses/antigravity");
    expect((await damagedNotice()).textContent).toContain(
      `Chats of agents set up on Antigravity CLI won't run on a coding harness until you reset these settings, ${NO_POOL}.`,
    );
    const dialog = await openConfirm();
    expect(within(dialog).getByRole("heading").textContent).toBe("Reset Antigravity CLI's pool setting?");
    expect(dialog.textContent).toContain(
      "This removes a damaged pool setting. Antigravity CLI runs on each computer's own sign-in, so there is no pool to choose.",
    );
    expect(dialog.textContent).toContain(
      "Antigravity CLI's other settings stay as they are, except any that can't be read.",
    );
    fireEvent.click(within(dialog).getByRole("button", { name: "Reset pool setting" }));
    await waitFor(() => expect(resets()).toEqual([{ harness: "antigravity", resetKeeps: "rest" }]));
  });
});

describe("a reset the runtime refuses", () => {
  const refuse = (code: string): Answer => ({ ok: false, error: { message: `raw ${code}`, details: { code } } });
  const confirmReset = async () => {
    open();
    const dialog = await openConfirm("work");
    const before = reads();
    fireEvent.click(within(dialog).getByRole("button", { name: "Reset and use Work Pool" }));
    return before;
  };

  it.each([
    ["owner_only", "Nothing was changed: only the operator can reset Claude Code's settings.", false],
    ["invalid_harness", "Nothing was changed: Arc has no settings to reset for Claude Code.", false],
    ["pool_required", "Nothing was changed: choose a pool for Claude Code first.", false],
    ["pool_not_used", "Nothing was changed: Claude Code doesn't use an account pool.", false],
    ["pool_not_found", "Nothing was changed: Work Pool no longer exists, so choose another one.", false],
    [
      "not_damaged",
      "Claude Code's saved settings are no longer damaged, so this reset did nothing. They may have been reset already: check which pool it uses.",
      true,
    ],
    [
      "would_lose_more",
      "Nothing was changed: none of Claude Code's settings can be read any more, so a reset would now lose them all.",
      true,
    ],
    [
      "reset_keeps_required",
      "Nothing was changed: Arc couldn't tell what you had agreed to lose, so reload the page and try again.",
      false,
    ],
    ["a_newer_one", "Couldn't reset Claude Code's settings: raw a_newer_one", false],
  ])("%s closes the window and says why", async (code, words, readsAgain) => {
    onReset = () => refuse(code);
    const before = await confirmReset();
    await waitFor(() => expect(state.toast.error).toHaveBeenCalledWith(words));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    const button = await resetButton();
    await waitFor(() => expect(button).toHaveFocus());
    await waitFor(() => expect(reads() > before).toBe(readsAgain));
    expect(state.toast.success).not.toHaveBeenCalled();
    expect(resets()).toHaveLength(1);
  });

  it.each([
    [
      "settings_unavailable",
      "Nothing was changed: Claude Code's settings can't be read or saved right now, so try again in a moment.",
    ],
    ["copy_failed", "Arc couldn't keep a copy of the damaged settings, so nothing was reset. Try again."],
  ])("%s keeps the window open to try again", async (code, words) => {
    onReset = () => refuse(code);
    await confirmReset();
    const dialog = await screen.findByRole("alertdialog");
    expect((await within(dialog).findByRole("alert")).textContent).toBe(words);
    expect(state.toast.success).not.toHaveBeenCalled();
    fireEvent.click(await within(dialog).findByRole("button", { name: "Reset and use Work Pool" }));
    await waitFor(() => expect(resets()).toHaveLength(2));
    expect(resets()[1]).toEqual(resets()[0]);
  });

  it("doesn't claim that nothing changed when no answer came, and reads the settings again", async () => {
    onReset = () => Promise.reject(new Error("timed out"));
    const before = await confirmReset();
    await waitFor(() =>
      expect(state.toast.error).toHaveBeenCalledWith(
        "Arc didn't answer, so check whether Claude Code's settings were reset before you try again.",
      ),
    );
    const button = await resetButton();
    await waitFor(() => expect(button).toHaveFocus());
    await waitFor(() => expect(reads()).toBeGreaterThan(before));
  });
});

describe("a harness whose settings can't be read right now", () => {
  it("offers another try and no reset, and shows the settings once they can be read", async () => {
    views.claude = UNREADABLE;
    open();
    const notice = await find("[data-harness-settings-unavailable]");
    expect(notice.textContent).toBe(
      "Couldn't read Claude Code's settingsTry againUntil Arc can read them, chats of agents set up on Claude Code won't run on a coding harness when no pool is set on the chat, its agent or its project. Chats on Arc, and chats with a pool of their own, may not run either. Try again in a moment. If this keeps happening, restart Arc.",
    );
    expect(document.querySelector("[data-harness-reset]")).toBeNull();
    expectNothingDamagedShown();
    views.claude = HEALTHY;
    fireEvent.click(within(notice).getByRole("button", { name: "Try again" }));
    await findPoolChosen("Work Pool");
  });
});

describe("Antigravity while its settings can't be read right now", () => {
  it("says that none of its chats starts or resumes, and offers another try and no reset", async () => {
    views.antigravity = { ...AGY_DAMAGED, storedSettings: { state: "unavailable" } };
    open("/admin/harnesses/antigravity");
    const notice = await find("[data-harness-settings-unavailable]");
    expect(notice.textContent).toBe(
      "Couldn't read Antigravity CLI's settingsTry againAntigravity CLI chats won't start or resume until Arc can read these settings. Try again in a moment. If this keeps happening, restart Arc.",
    );
    expect(document.querySelector("[data-harness-reset]")).toBeNull();
  });
});

describe("a runtime that says nothing about the saved settings", () => {
  it("shows the page as before", async () => {
    views.claude = { ...HEALTHY, storedSettings: undefined, poolId: undefined, poolName: undefined };
    open();
    await findPoolChosen("Default Pool");
    for (const part of ["limit", "model", "reporting", "sessions"]) {
      expect(document.querySelector(`[data-harness-${part}]`), part).not.toBeNull();
    }
    expect(document.querySelector("[data-harness-settings-damaged], [data-harness-settings-unavailable]")).toBeNull();
  });
});

describe("the harnesses overview", () => {
  const claudeRow = () => find('[data-harness-inventory-row="claude"]');
  const expectNothingShownAsSet = (row: HTMLElement) => {
    expect(row.querySelector("[data-harness-pool-link], [data-harness-fallback-pool-link]")).toBeNull();
    for (const shown of ["Default Pool", "Reporting:", "Model chain:", "At a limit:", "0 sessions"]) {
      expect(row.textContent).not.toContain(shown);
    }
  };

  it.each([
    ["Saved settings are damaged", ALL_DAMAGED],
    ["Saved pool is damaged", POOL_DAMAGED],
    ["Settings couldn't be read", UNREADABLE],
  ])("says “%s” in place of a pool, and links to the harness", async (words, view) => {
    views.claude = view;
    open("/admin/harnesses?tab=harnesses");
    const link = await find('[data-harness-settings-fault="claude"]');
    expect(link.textContent).toBe(words);
    expect(link).toHaveAttribute("href", "/admin/harnesses/claude");
    expectNothingShownAsSet(await claudeRow());
  });

  it("says when one harness couldn't be loaded, and shows no default for it", async () => {
    failingHarness = "claude";
    open("/admin/harnesses?tab=harnesses");
    expect((await find('[data-harness-settings-fault="claude"]')).textContent).toBe("Couldn't load settings");
    expectNothingShownAsSet(await claudeRow());
    expect((await find('[data-harness-inventory-row="codex"]')).textContent).toContain("Fallback: Work Pool");
  });

  it("says a harness is loading until its first answer, and shows no default for it", async () => {
    render(
      <MemoryRouter>
        <HarnessesOverviewTab
          endpointIds={["claude", "codex"]}
          views={{ codex: { ...HEALTHY, harness: "codex", scope: "harness:codex" } }}
          loading={false}
          error={null}
          now={NOW}
          reload={async () => {}}
        />
      </MemoryRouter>,
    );
    expect((await find('[data-harness-settings-fault="claude"]')).textContent).toBe("Loading settings…");
    expectNothingShownAsSet(await claudeRow());
  });

  it("counts no warning from accounts that aren't in use while the settings are damaged or can't be read", () => {
    const cooling: Partial<HarnessPoolView> = {
      readyAccounts: [
        { profileId: "anthropic:one", provider: "anthropic", state: "cooling", restingUntil: NOW + 60_000 },
      ],
    };
    expect(countHarnessWarnings({ claude: { ...HEALTHY, ...cooling } }, NOW)).toBe(1);
    expect(countHarnessWarnings({ claude: { ...HEALTHY, ...cooling, storedSettings: undefined } }, NOW)).toBe(1);
    for (const view of [ALL_DAMAGED, POOL_DAMAGED, UNREADABLE]) {
      expect(countHarnessWarnings({ claude: { ...view, ...cooling } }, NOW)).toBe(0);
    }
  });

  it("says Pool unavailable and names no Default Pool when the harness's pool can't be looked up", async () => {
    views.claude = {
      ...FAULTY,
      storedSettings: { state: "ok" },
      poolUnreadable: true,
      readyAccounts: [],
      list: [],
    };
    open("/admin/harnesses?tab=harnesses");
    const link = await find('[data-harness-settings-fault="claude"]');
    expect(link.textContent).toBe("Pool unavailable");
    expect(link).toHaveAttribute("href", "/admin/harnesses/claude");
    expectNothingShownAsSet(await claudeRow());
    expect(
      countHarnessWarnings(
        {
          claude: {
            ...views.claude,
            readyAccounts: [
              { profileId: "anthropic:one", provider: "anthropic", state: "cooling", restingUntil: NOW + 60_000 },
            ],
          },
        },
        NOW,
      ),
    ).toBe(0);
  });

  it("names the pool as before when the runtime says nothing about the saved settings", async () => {
    views.claude = { ...HEALTHY, storedSettings: undefined, poolId: undefined, poolName: undefined };
    open("/admin/harnesses?tab=harnesses");
    const row = await claudeRow();
    await waitFor(() => expect(row.querySelector('[data-harness-fallback-pool-link="default"]')).not.toBeNull());
    expect(row.textContent).toContain("Fallback: Default Pool");
  });
});
