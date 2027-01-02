/** @vitest-environment jsdom */

/**
 * The Accounts page as one list of accounts, each with a Used for panel
 * (routing experience, section 05, frame 1). The panel draws the runtime's
 * rows (`providers.usedFor`) and derives none of them; a switch that can bill
 * asks once, one that cannot writes at once, and switching off always writes
 * at once. The top line names what can add to a bill and any kind nothing is
 * used for automatically. A move in the list writes an order and nothing else.
 */

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => {
  const request = vi.fn();
  return {
    request,
    gateway: { status: "connected", request, on: vi.fn(() => () => {}) },
    routing: {
      getTable: vi.fn(async () => ({ providerOrder: ["anthropic", "openai-codex", "openai"], rules: [], lists: [] })),
      setTable: vi.fn(async (_table: unknown) => undefined),
    },
    toast: { success: vi.fn(), error: vi.fn() },
  };
});

vi.mock("sonner", () => ({ toast: state.toast }));
vi.mock("@/gateway/hooks", () => ({
  useGateway: () => state.gateway,
  useGatewayStatus: () => ({ status: "connected" }),
}));
vi.mock("@/gateway/routing", () => ({ useRoutingApi: () => state.routing }));
vi.mock("@/gateway/providerUsage", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/providerUsage")>()),
  invalidateProviderUsage: vi.fn(),
  clearAccountCooldown: vi.fn(async () => undefined),
}));
vi.mock("@/gateway/jobsApi", () => ({
  useProviderCooldowns: () => ({}),
  useProviderHealth: () => ({ data: { updatedAt: Date.now(), issues: [] }, loading: false }),
  useProviderUsage: () => ({ data: { updatedAt: Date.now(), providers: [] }, loading: false }),
}));
vi.mock("@/site-assist/schema", () => ({ defineAssist: (definition: unknown) => definition }));
vi.mock("@/site-assist/SiteAssistContext", () => ({ useAssistDefinition: vi.fn() }));
vi.mock("@/site-assist/AssistPrompt", () => ({ ASSIST_PILL_CLASS: "", AssistPromptButton: () => null }));
vi.mock("@/components/setup/ProviderSetupScreen", () => ({ ProviderSetupScreen: () => null }));
vi.mock("@/components/ProviderLogo", () => ({ ProviderLogo: () => null }));
vi.mock("@/components/ProviderDetailModal", async () => {
  const { AccountActionBar } = await import("@/components/provider-detail/AccountActionBar");
  const { UsedForSection } = await import("@/components/provider-detail/UsedForSection");
  return {
    ProviderDetailModal: (props: {
      profileId?: string;
      actions?: Parameters<typeof AccountActionBar>[0]["actions"];
      usedFor?: Parameters<typeof UsedForSection>[0];
      focusSection?: "used-for";
      onOpenChange?: (open: boolean) => void;
    }) => (
      <div data-test-modal={props.profileId} data-focus-section={props.focusSection ?? ""}>
        {props.onOpenChange ? (
          <button type="button" data-test-modal-close onClick={() => props.onOpenChange?.(false)}>
            Close window
          </button>
        ) : null}
        {props.actions ? <AccountActionBar actions={props.actions} /> : null}
        {props.usedFor ? <UsedForSection {...props.usedFor} /> : null}
      </div>
    ),
  };
});
vi.mock("@/components/ModelPickerModal", () => ({ isModelFresh: () => true, modelVersion: () => 1 }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));

import { UsedForSection } from "@/components/provider-detail/UsedForSection";
import { ProvidersSection } from "@/components/settings/ProvidersSection";
import { BILL_LINE_OPEN_KEY } from "@/components/settings/used-for/ProvidersBillLine";
import type { UsedForAnswer } from "@/gateway/accountUsedFor";

type Row = Record<string, unknown>;

// Frame 1's instance: a Claude sign-in, a ChatGPT sign-in, and an OpenAI key
// added beside them.
const CLAUDE = { id: "anthropic:max", provider: "anthropic", source: "profile", type: "oauth", routable: true };
const CHATGPT = { id: "openai-codex:plus", provider: "openai-codex", source: "profile", type: "oauth", routable: true };
const KEY = {
  id: "openai:default",
  provider: "openai",
  source: "profile",
  type: "api_key",
  routable: false,
  place: "not_routable",
  // The catalogue offers more than the runtime says this account serves: the page draws the runtime's rows.
  catalogueKinds: ["chat", "image-generation", "embedding", "judgement", "web-search", "speech", "transcription"],
};

const wire = (kind: string, routable: boolean, phrase: string, extra: Row = {}) => ({
  kind,
  place: routable ? "routable" : "not_routable",
  routable,
  phrase,
  canBill: phrase === "pay_per_use" || phrase === "plan_can_cost_extra",
  ...(phrase === "plan_can_cost_extra" && !routable ? { why: "needs_ok" } : {}),
  ...extra,
});

const USED_FOR: Record<string, { stepOpen: boolean; rows: Row[]; planQuestion?: Row }> = {
  "anthropic:max": {
    stepOpen: false,
    rows: [wire("chat", true, "in_your_plan"), wire("image-description", true, "in_your_plan"), wire("pdf-reading", true, "in_your_plan")],
  },
  "openai-codex:plus": {
    stepOpen: false,
    rows: [wire("chat", true, "in_your_plan"), wire("image-generation", true, "in_your_plan")],
  },
  "openai:default": {
    stepOpen: false,
    rows: [
      wire("chat", false, "pay_per_use"),
      wire("image-generation", false, "pay_per_use"),
      wire("transcription", false, "pay_per_use"),
      wire("spoken-replies", true, "pay_per_use"),
      wire("embedding", true, "pay_per_use"),
    ],
  },
};

let usedFor = USED_FOR;
let purposes: unknown = {};

function answer(rows: Row[]) {
  state.request.mockImplementation(async (method: string, params: Record<string, unknown> = {}) => {
    if (method === "onboard.status") {
      return { ok: true, payload: { providers: rows, accountOrder: { anthropic: ["anthropic:max"] } } };
    }
    if (method === "config.get") return { ok: true, payload: { config: {} } };
    if (method === "providers.usedFor") {
      const found = usedFor[params.profileId as string];
      return found ? { ok: true, payload: { ok: true, profileId: params.profileId, ...found } } : { ok: false, error: { message: "unknown" } };
    }
    if (method === "providers.setAccountPlace") {
      return { ok: true, payload: { ok: true, profileId: params.profileId, kind: params.kind, place: params.place, clearedAllowed: [] } };
    }
    if (method === "models.purposes") return { ok: true, payload: purposes };
    return { ok: true, payload: {} };
  });
}

const calls = (method: string) =>
  state.request.mock.calls.filter(([name]) => name === method).map(([, params]) => params) as Array<Record<string, unknown>>;

/**
 * Accounts rows stay slim with no inline Used for panels; clicking an account
 * opens its unified window showing its Used for switches. `openAccount` clicks
 * the named row so its modal opens.
 */
async function renderPage(rows: Row[] = [CLAUDE, CHATGPT, KEY]) {
  answer(rows);
  render(<ProvidersSection />);
  await waitFor(() => expect(document.querySelectorAll("[data-routing-row]").length).toBe(rows.length));
  const profileCount = rows.filter((r) => r.source === "profile").length;
  if (profileCount > 0) {
    await waitFor(() => expect(calls("providers.usedFor").length).toBeGreaterThanOrEqual(profileCount));
  }
}

async function openAccount(profileId: string): Promise<HTMLElement> {
  const row = document.querySelector(`[data-routing-row="${profileId}"]`) as HTMLElement;
  fireEvent.click(within(row).getByRole("button", { name: /: details$/ }));
  return waitFor(() => {
    const found = document.querySelector(`[data-used-for="${profileId}"]`);
    if (!found) throw new Error(`no used-for section for ${profileId}`);
    return found as HTMLElement;
  });
}

const panel = (profileId: string) => document.querySelector(`[data-used-for="${profileId}"]`) as HTMLElement | null;
const kindsIn = (profileId: string) =>
  [...(panel(profileId)?.querySelectorAll("[data-used-for-kind]") ?? [])].map((row) => row.getAttribute("data-used-for-kind"));

beforeEach(() => {
  usedFor = USED_FOR;
  purposes = {};
  state.request.mockReset();
  state.toast.success.mockReset();
  state.toast.error.mockReset();
  state.routing.setTable.mockClear();
});

describe("the Used for section in the account window", () => {
  it("keeps rows slim with no inline Used for panels until an account window is opened", async () => {
    await renderPage();
    expect(document.querySelectorAll("[data-used-for]")).toHaveLength(0);
    expect(document.querySelectorAll("[data-used-for-kind]")).toHaveLength(0);
  });

  it("opens the account window focused on Used for when a ?account= link names one", async () => {
    window.history.replaceState({}, "", "/admin/accounts?account=openai:default");
    try {
      await renderPage();
      await waitFor(() => expect(kindsIn("openai:default").length).toBe(5));
      expect(document.querySelector('[data-test-modal="openai:default"]')).toHaveAttribute("data-focus-section", "used-for");
      expect(panel("anthropic:max")).toBeNull();
      expect(panel("openai-codex:plus")).toBeNull();
    } finally {
      window.history.replaceState({}, "", "/");
    }
  });

  it("draws the runtime's rows for each account, in its order, and no kind the runtime did not send", async () => {
    await renderPage();
    const keyPanel = await openAccount("openai:default");
    expect(kindsIn("openai:default")).toEqual(["chat", "image-generation", "transcription", "spoken-replies", "embedding"]);
    const key = within(keyPanel);
    expect(key.getByRole("switch", { name: /^Spoken replies:/ })).toHaveAttribute("aria-checked", "true");
    expect(key.getByRole("switch", { name: /^Chat:/ })).toHaveAttribute("aria-checked", "false");
    expect(key.getAllByText("Pay per use")).toHaveLength(5);
  });

  it("shows a plan account's Used for rows inside its window when opened", async () => {
    await renderPage();
    await openAccount("anthropic:max");
    expect(kindsIn("anthropic:max")).toEqual(["chat", "image-description", "pdf-reading"]);
  });

  it("asks once before a use that can bill is switched on, and writes only on the yes", async () => {
    await renderPage();
    const keyPanel = await openAccount("openai:default");
    fireEvent.click(within(keyPanel).getByRole("switch", { name: /^Chat:/ }));
    const dialog = await screen.findByRole("alertdialog");
    expect(within(dialog).getByText("OpenAI bills for this.", { exact: false })).toBeInTheDocument();
    expect(calls("providers.setAccountPlace")).toEqual([]);
    fireEvent.click(within(dialog).getByRole("button", { name: "Use for chat" }));
    await waitFor(() =>
      expect(calls("providers.setAccountPlace")).toEqual([
        { profileId: "openai:default", kind: "chat", place: "routable", shown: "pay_per_use" },
      ]),
    );
  });

  it("writes nothing when the question is answered no", async () => {
    await renderPage();
    const keyPanel = await openAccount("openai:default");
    fireEvent.click(within(keyPanel).getByRole("switch", { name: /^Making images:/ }));
    fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Keep it for when I pick it" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(calls("providers.setAccountPlace")).toEqual([]);
  });

  it("writes at once when a use that cannot bill is switched on, and when anything is switched off", async () => {
    usedFor = {
      ...USED_FOR,
      "anthropic:max": { stepOpen: false, rows: [wire("chat", true, "in_your_plan"), wire("pdf-reading", false, "in_your_plan")] },
    };
    await renderPage();
    const claudePanel = await openAccount("anthropic:max");
    fireEvent.click(within(claudePanel).getByRole("switch", { name: /^Reading PDFs:/ }));
    const keyPanel = await openAccount("openai:default");
    fireEvent.click(within(keyPanel).getByRole("switch", { name: /^Memory search:/ }));
    await waitFor(() =>
      expect(calls("providers.setAccountPlace")).toEqual([
        { profileId: "anthropic:max", kind: "pdf-reading", place: "routable", shown: "not_asked" },
        { profileId: "openai:default", kind: "embedding", place: "not_routable" },
      ]),
    );
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("draws the runtime's answer after a write it refused, not the switch as it was moved", async () => {
    await renderPage();
    await openAccount("openai:default");
    const base = state.request.getMockImplementation();
    state.request.mockImplementation(async (method: string, params: Record<string, unknown> = {}) =>
      method === "providers.setAccountPlace" ? { ok: false, error: { message: "refused" } } : base?.(method, params),
    );
    const spoken = () => within(panel("openai:default")!).getByRole("switch", { name: /^Spoken replies:/ });
    fireEvent.click(spoken());
    await waitFor(() => expect(state.toast.error).toHaveBeenCalledWith(expect.stringContaining("refused")));
    await waitFor(() => expect(spoken()).toHaveAttribute("aria-checked", "true"));
  });

  it("says how many models allowed one by one went with the provider's last account", async () => {
    await renderPage();
    const keyPanel = await openAccount("openai:default");
    const base = state.request.getMockImplementation();
    state.request.mockImplementation(async (method: string, params: Record<string, unknown> = {}) =>
      method === "providers.setAccountPlace"
        ? { ok: true, payload: { ok: true, clearedAllowed: ["openai/tts-1", "openai/gpt-4o-mini-tts"] } }
        : base?.(method, params),
    );
    fireEvent.click(within(keyPanel).getByRole("switch", { name: /^Spoken replies:/ }));
    await waitFor(() => expect(state.toast.success).toHaveBeenCalledWith(expect.stringContaining("2 models allowed one by one")));
  });
});

describe("why a use is where it is", () => {
  it("draws the runtime's reason for a use that is off, and where a use that is on comes in its kind's order", async () => {
    usedFor = {
      ...USED_FOR,
      "openai:default": {
        stepOpen: false,
        rows: [
          wire("chat", false, "pay_per_use", { why: "plan_covers", coveredBy: ["anthropic:max", "openai-codex:plus"] }),
          wire("image-generation", false, "pay_per_use", { why: "plan_covers", coveredBy: ["openai-codex:plus"] }),
          wire("transcription", false, "pay_per_use", { why: "placed_off" }),
          wire("spoken-replies", true, "pay_per_use", { position: 1 }),
          wire("judgement", true, "pay_per_use", { position: 2 }),
          wire("embedding", true, "pay_per_use", { position: 1 }),
        ],
      },
    };
    await renderPage();
    const keyPanel = await openAccount("openai:default");
    const note = (kind: string) =>
      keyPanel.querySelector(`[data-used-for-kind="${kind}"] [data-used-for-note]`)?.textContent;
    expect(note("chat")).toBe("Only when you pick it. Claude and ChatGPT cover Chat automatically.");
    expect(note("image-generation")).toBe("Only when you pick it. ChatGPT covers Making images automatically.");
    expect(note("transcription")).toBe("Only when you pick it.");
    expect(note("spoken-replies")).toBe("First choice.");
    expect(note("judgement")).toBe("Second choice.");
    expect(note("embedding")).toBe("First choice.");
  });
});

describe("the top line", () => {
  const toggle = () => document.querySelector('[data-bill-line="bills"] [data-bill-line-toggle]') as HTMLElement;

  beforeEach(() => {
    window.localStorage.removeItem(BILL_LINE_OPEN_KEY);
  });

  it("starts collapsed, as one line with the count", async () => {
    await renderPage();
    const line = await waitFor(() => {
      const el = document.querySelector('[data-bill-line="bills"]') as HTMLElement | null;
      if (!el) throw new Error("bill line not rendered");
      return el;
    });
    expect(line.textContent).toContain("2 uses can add to a bill");
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
    expect(line.textContent).not.toContain("Spoken replies and Memory search, on OpenAI.");
    expect(within(line).queryByRole("button", { name: "Show OpenAI" })).toBeNull();
  });

  it("opens on a click to name each use that can add to a bill with its account, and Show opens that account window on Used for", async () => {
    await renderPage();
    await waitFor(() => expect(toggle()).not.toBeNull());
    fireEvent.click(toggle());
    const line = document.querySelector('[data-bill-line="bills"]') as HTMLElement;
    expect(toggle().getAttribute("aria-expanded")).toBe("true");
    expect(line.textContent).toContain("Spoken replies and Memory search, on OpenAI.");
    // No modal open until Show opens it.
    expect(kindsIn("openai:default")).toEqual([]);
    fireEvent.click(within(line).getByRole("button", { name: "Show OpenAI" }));
    await waitFor(() => expect(kindsIn("openai:default").length).toBe(5));
    expect(document.querySelector('[data-test-modal="openai:default"]')).toHaveAttribute("data-focus-section", "used-for");
  });

  it("remembers whether it was left open, in this browser", async () => {
    await renderPage();
    await waitFor(() => expect(toggle()).not.toBeNull());
    fireEvent.click(toggle());
    expect(window.localStorage.getItem(BILL_LINE_OPEN_KEY)).toBe("1");
    cleanup();
    await renderPage();
    await waitFor(() => expect(toggle()).not.toBeNull());
    expect(toggle().getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(toggle());
    expect(window.localStorage.getItem(BILL_LINE_OPEN_KEY)).toBe("0");
    cleanup();
    await renderPage();
    await waitFor(() => expect(toggle()).not.toBeNull());
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
  });

  it("works without storage, collapsed", async () => {
    const getItem = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    const setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    try {
      await renderPage();
      await waitFor(() => expect(toggle()).not.toBeNull());
      expect(toggle().getAttribute("aria-expanded")).toBe("false");
      fireEvent.click(toggle());
      expect(toggle().getAttribute("aria-expanded")).toBe("true");
    } finally {
      getItem.mockRestore();
      setItem.mockRestore();
    }
  });

  it("shows no bill line when nothing is known to add to a bill", async () => {
    usedFor = { "anthropic:max": USED_FOR["anthropic:max"], "openai-codex:plus": USED_FOR["openai-codex:plus"] };
    await renderPage([CLAUDE, CHATGPT]);
    await openAccount("anthropic:max");
    expect(kindsIn("anthropic:max")).toEqual(["chat", "image-description", "pdf-reading"]);
    expect(document.querySelector("[data-bill-line]")).toBeNull();
    expect(document.body.textContent).not.toContain("Nothing Arc uses by itself can add to a bill.");
  });

  describe("counts every account Arc uses by itself, wherever the page draws it", () => {
    const ROUTER = {
      id: "cliproxy:default",
      provider: "cliproxy",
      source: "profile",
      type: "api_key",
      routerType: "cliproxy",
      customName: "CLIProxyAPI",
      baseUrl: "http://127.0.0.1:8317/v1",
      routable: true,
    };
    const routerUse = (routable: boolean, phrase: string) => ({
      ...USED_FOR,
      "cliproxy:default": { stepOpen: false, rows: [wire("chat", routable, phrase)] },
    });
    const pool = (id: string, accountOrder: string[]) => ({
      id,
      name: id === "default" ? "Default Pool" : "Work",
      isDefault: id === "default",
      accountOrder,
      strategy: { kind: "inherit" },
      accountCount: accountOrder.length,
    });
    const line = () => document.querySelector("[data-bill-line]") as HTMLElement | null;

    /** The page with these accounts, and these pools when given. */
    function show(rows: Row[], pools?: { pools: Row[]; unpooledProfileIds?: string[] }) {
      answer(rows);
      const base = state.request.getMockImplementation();
      state.request.mockImplementation(async (method: string, params: Record<string, unknown> = {}) =>
        method === "pools.list" && pools
          ? { ok: true, payload: { defaultPoolId: "default", ...pools } }
          : base?.(method, params),
      );
      render(<ProvidersSection />);
    }

    it("names a router used automatically on a pay-per-use key, and Show opens its window", async () => {
      usedFor = routerUse(true, "pay_per_use");
      show([ROUTER], { pools: [pool("default", ["cliproxy:default"])] });
      await waitFor(() => expect(line()?.dataset.billLine).toBe("bills"));
      expect(line()?.textContent).toContain("1 use can add to a bill");
      fireEvent.click(toggle());
      expect(line()?.textContent).toContain("Chat, on CLIProxyAPI");
      fireEvent.click(within(line()!).getByRole("button", { name: /^Show CLIProxyAPI/ }));
      await waitFor(() => expect(document.querySelector('[data-test-modal="cliproxy:default"]')).not.toBeNull());
    });

    it.each([
      ["on a flat rate", true, "in_your_plan"],
      ["on a pay-per-use key, used only when picked", false, "pay_per_use"],
    ])("shows no bill line for a router %s", async (_case, routable, phrase) => {
      usedFor = routerUse(routable, phrase);
      show([ROUTER]);
      await waitFor(() => expect(calls("providers.usedFor").map((params) => params.profileId)).toEqual([ROUTER.id]));
      fireEvent.click(screen.getByRole("button", { name: "CLIProxyAPI: details" }));
      await waitFor(() => expect(kindsIn(ROUTER.id)).toEqual(["chat"]));
      expect(line()).toBeNull();
    });

    it("leaves out a use whose models are all switched off, unless a coding harness pays with the account", async () => {
      const rows = (extra: Row) => [
        wire("chat", true, "pay_per_use", extra),
        wire("image-generation", true, "pay_per_use", { modelsOff: true }),
        wire("embedding", true, "pay_per_use"),
      ];
      usedFor = { ...USED_FOR, "openai:default": { stepOpen: false, rows: rows({ modelsOff: true }) } };
      show([CLAUDE, KEY]);
      await waitFor(() => expect(line()?.textContent).toContain("1 use can add to a bill"));
      fireEvent.click(toggle());
      expect(line()?.textContent).toContain("Memory search, on OpenAI.");
      expect(line()?.textContent).not.toContain("Making images");
      cleanup();

      usedFor = { ...USED_FOR, "openai:default": { stepOpen: false, rows: rows({ modelsOff: true, harnessBills: true }) } };
      show([CLAUDE, KEY]);
      await waitFor(() => expect(line()?.textContent).toContain("2 uses can add to a bill"));
      expect(line()?.textContent).toContain("Chat and Memory search, on OpenAI.");
    });

    it("counts a use marked as switched off for an account only another pool has: that is Default Pool's view", async () => {
      const rows = [wire("image-generation", true, "pay_per_use", { modelsOff: true }), wire("embedding", true, "pay_per_use")];
      usedFor = { ...USED_FOR, "openai:default": { stepOpen: false, rows } };
      show([CLAUDE, KEY], { pools: [pool("default", ["anthropic:max"]), pool("work", ["openai:default"])] });
      await waitFor(() => expect(line()?.textContent).toContain("2 uses can add to a bill"));
      cleanup();
      show([CLAUDE, KEY], { pools: [pool("default", ["anthropic:max", "openai:default"]), pool("work", [])] });
      await waitFor(() => expect(line()?.textContent).toContain("1 use can add to a bill"));
    });

    it("names a router on a flat rate with one model on pay per use that is used automatically", async () => {
      usedFor = {
        ...USED_FOR,
        "cliproxy:default": { stepOpen: false, rows: [wire("chat", true, "in_your_plan", { billingModels: ["paid-y"] })] },
      };
      show([ROUTER]);
      await waitFor(() => expect(line()?.textContent).toContain("1 use can add to a bill"));
      fireEvent.click(toggle());
      expect(line()?.textContent).toContain("Chat, on CLIProxyAPI");
    });

    it("says nothing about bills while the router has no answer", async () => {
      show([CLAUDE, ROUTER]);
      await waitFor(() =>
        expect(calls("providers.usedFor").map((params) => params.profileId)).toEqual(["anthropic:max", "cliproxy:default"]),
      );
      await waitFor(() => expect(document.querySelector('[data-routing-row="anthropic:max"]')).not.toBeNull());
      expect(line()).toBeNull();
    });

    it("counts the accounts synced behind a router in place of its own connection", async () => {
      const synced = {
        id: "anthropic:via:cliproxy:a1",
        provider: "anthropic",
        source: "profile",
        type: "oauth",
        via: { adapter: "cliproxy", connectionProfileId: ROUTER.id, prefix: "a1", ref: "ref-a1", label: "CLIProxyAPI" },
      };
      usedFor = {
        ...routerUse(true, "pay_per_use"),
        [synced.id]: { stepOpen: false, rows: [wire("chat", true, "in_your_plan")] },
      };
      show([ROUTER, synced], { pools: [pool("default", [ROUTER.id, synced.id])] });
      await waitFor(() => expect(calls("providers.usedFor").map((params) => params.profileId)).toContain(ROUTER.id));
      await openAccount(synced.id);
      expect(kindsIn(synced.id)).toEqual(["chat"]);
      expect(line()).toBeNull();
    });

    it("counts an account of a pool that is not open, and leaves out one in no pool", async () => {
      const pools = [pool("default", ["anthropic:max"]), pool("work", ["openai:default"])];
      show([CLAUDE, KEY], { pools });
      await waitFor(() => expect(line()?.textContent).toContain("2 uses can add to a bill"));
      expect(document.querySelector('[data-routing-row="openai:default"]')).toBeNull();
      cleanup();
      state.request.mockClear();

      show([CLAUDE, KEY], {
        pools: [pool("default", ["anthropic:max"]), pool("work", [])],
        unpooledProfileIds: ["openai:default"],
      });
      await waitFor(() => expect(calls("providers.usedFor").map((params) => params.profileId)).toContain("openai:default"));
      await openAccount("anthropic:max");
      expect(kindsIn("anthropic:max")).toEqual(["chat", "image-description", "pdf-reading"]);
      expect(line()).toBeNull();
    });

    it("counts what a coding harness pays with from its own list: a key off for Chat, in a pool or in none", async () => {
      usedFor = {
        ...USED_FOR,
        "openai:default": {
          stepOpen: false,
          rows: [wire("chat", false, "pay_per_use", { harnessBills: true }), wire("embedding", true, "pay_per_use")],
        },
      };
      show([CLAUDE, KEY], { pools: [pool("default", ["anthropic:max", "openai:default"])] });
      await waitFor(() => expect(line()?.textContent).toContain("2 uses can add to a bill"));
      cleanup();

      // In no pool nothing else uses it by itself, so only the harness's use counts.
      show([CLAUDE, KEY], {
        pools: [pool("default", ["anthropic:max"]), pool("work", [])],
        unpooledProfileIds: ["openai:default"],
      });
      await waitFor(() => expect(line()?.textContent).toContain("1 use can add to a bill"));
      fireEvent.click(toggle());
      expect(line()?.textContent).toContain("Chat, on OpenAI");
    });

    it("counts a router's own connection beside its synced accounts only when a coding harness pays with it", async () => {
      const synced = {
        id: "anthropic:via:cliproxy:a1",
        provider: "anthropic",
        source: "profile",
        type: "oauth",
        via: { adapter: "cliproxy", connectionProfileId: ROUTER.id, prefix: "a1", ref: "ref-a1", label: "CLIProxyAPI" },
      };
      usedFor = {
        ...USED_FOR,
        [ROUTER.id]: { stepOpen: false, rows: [wire("chat", false, "pay_per_use", { harnessBills: true })] },
        [synced.id]: { stepOpen: false, rows: [wire("chat", true, "in_your_plan")] },
      };
      show([ROUTER, synced], { pools: [pool("default", [synced.id])] });
      await waitFor(() => expect(line()?.textContent).toContain("1 use can add to a bill"));
    });

    it.each([
      ["another pool", ["anthropic:max"], ["openai:default"], false],
      ["the open pool", ["anthropic:max", "openai:default"], [], true],
    ])("Show on an account of %s offers to remove it from the open pool only if it is there", async (_case, open, work, offered) => {
      show([CLAUDE, KEY], { pools: [pool("default", open), pool("work", work)] });
      await waitFor(() => expect(line()?.textContent).toContain("2 uses can add to a bill"));
      fireEvent.click(toggle());
      fireEvent.click(within(line()!).getByRole("button", { name: /^Show / }));
      await waitFor(() => expect(document.querySelector('[data-test-modal="openai:default"]')).not.toBeNull());
      const accountWindow = within(document.querySelector('[data-test-modal="openai:default"]') as HTMLElement);
      expect(accountWindow.getByRole("button", { name: "Disconnect" })).toBeInTheDocument();
      expect(accountWindow.queryAllByRole("button", { name: "Remove from Default Pool" })).toHaveLength(offered ? 1 : 0);
    });
  });

  it("names a kind an account serves when the runtime's list for it has nothing used automatically", async () => {
    purposes = {
      revision: 1,
      purposes: {
        embedding: { providers: [], lists: { routable: [], notRoutable: [{ key: "openai/text-embedding-3-small" }], customised: false } },
        speech: { providers: [], lists: { routable: [{ key: "microsoft/voice" }], notRoutable: [], customised: false } },
      },
    };
    usedFor = {
      ...USED_FOR,
      "openai:default": {
        stepOpen: false,
        rows: [wire("spoken-replies", false, "pay_per_use"), wire("embedding", false, "pay_per_use")],
      },
    };
    await renderPage();
    await waitFor(() => expect(document.querySelector('[data-bill-line="quiet"]')).not.toBeNull());
    expect(document.querySelector('[data-bill-line="quiet"]')?.textContent).not.toContain(
      "Nothing Arc uses by itself can add to a bill.",
    );
    expect(document.querySelector("[data-quiet-kinds]")?.textContent).toContain("Memory search");
    expect(document.querySelector("[data-quiet-kinds]")?.textContent).toContain(
      "Arc will not pick anything for it by itself.",
    );
    // Spoken replies still has the free voice used automatically: not named.
    expect(document.querySelector("[data-quiet-kinds]")?.textContent).not.toContain("Spoken replies");
  });
});

describe("an account whose last step was closed early", () => {
  it("shows Finish setup on the row, offers the step in the account window, and closing it once more writes nothing", async () => {
    usedFor = {
      ...USED_FOR,
      "openai:default": {
        stepOpen: true,
        rows: [
          wire("chat", false, "pay_per_use", { proposed: "not_routable" }),
          wire("spoken-replies", false, "pay_per_use", { proposed: "routable", held: true }),
        ],
      },
    };
    await renderPage([CLAUDE, CHATGPT, { ...KEY, placeStepOpen: true }]);
    expect(document.querySelector('[data-step-offered-chip="openai:default"]')).toHaveTextContent("Finish setup");
    await openAccount("openai:default");
    expect(document.querySelector('[data-step-offered="openai:default"]')).toHaveTextContent(
      "Waiting for your OK: chat won't use this connection until you click Allow.",
    );
    fireEvent.click(screen.getByRole("button", { name: "Allow" }));
    const dialog = await screen.findByRole("dialog");
    expect(await within(dialog).findByText("OpenAI is connected")).toBeInTheDocument();
    // The held use starts where the default proposes it; nothing is written yet.
    expect(within(dialog).getByRole("switch", { name: /^Spoken replies:/ })).toHaveAttribute("aria-checked", "true");
    fireEvent.keyDown(dialog, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(calls("providers.confirmPlaces")).toEqual([]);
    expect(calls("providers.setAccountPlace")).toEqual([]);
  });
});

describe("an account whose plan question is open", () => {
  const OLLAMA = {
    id: "cloud-ollama:default",
    provider: "cloud-ollama",
    source: "profile",
    type: "api_key",
    accountKind: "subscription",
    accountPlan: true,
    routable: false,
    placeStepOpen: true,
    catalogueAccount: { plan: "always", planUnlessDeclined: true },
  };
  const waits = (kind: string) => wire(kind, false, "in_your_plan", { proposed: "routable", held: true });
  const openQuestion = {
    stepOpen: true,
    rows: [waits("chat"), waits("pdf-reading")],
    planQuestion: { on: "in_your_plan", off: "pay_per_use", onKinds: ["chat", "pdf-reading"], offKinds: ["chat", "pdf-reading"] },
  };

  it("says nothing of its billing on the row, and a press opens the window at the uses, where the question stands", async () => {
    usedFor = { ...USED_FOR, "cloud-ollama:default": openQuestion };
    await renderPage([CLAUDE, OLLAMA]);
    const row = document.querySelector('[data-routing-row="cloud-ollama:default"]') as HTMLElement;
    expect(within(row).getByText("Finish setup")).toBeInTheDocument();
    expect(row.querySelector("[data-billing]")).toBeNull();
    expect(row.querySelector("[data-account-kind]")).toBeNull();
    // The other account still says how it bills.
    await waitFor(() => expect(document.querySelector('[data-routing-row="anthropic:max"] [data-billing]')).not.toBeNull());

    await openAccount("cloud-ollama:default");
    expect(document.querySelector("[data-test-modal]")).toHaveAttribute("data-focus-section", "used-for");
    expect(screen.getByRole("switch", { name: "This account is on a plan" })).toBeChecked();
    // The last step can't be confirmed without the answer, so its Allow isn't offered beside the question.
    expect(document.querySelector("[data-step-offered]")).toBeNull();
    expect(screen.queryByRole("button", { name: "Allow" })).toBeNull();
  });

  it("saves the answer with every use, and draws what the runtime then says", async () => {
    usedFor = { ...USED_FOR, "cloud-ollama:default": openQuestion };
    await renderPage([OLLAMA]);
    await openAccount("cloud-ollama:default");
    fireEvent.click(screen.getByRole("switch", { name: "This account is on a plan" }));
    fireEvent.click(screen.getByRole("switch", { name: /^Reading PDFs:/ }));
    usedFor = {
      ...USED_FOR,
      "cloud-ollama:default": { stepOpen: false, rows: [wire("chat", true, "pay_per_use"), wire("pdf-reading", false, "pay_per_use")] },
    };
    fireEvent.click(screen.getByRole("button", { name: "Use automatically" }));
    await waitFor(() =>
      expect(calls("providers.confirmPlaces")).toEqual([
        {
          profileId: "cloud-ollama:default",
          places: [
            { kind: "chat", place: "routable" },
            { kind: "pdf-reading", place: "not_routable" },
          ],
          accountPlan: false,
        },
      ]),
    );
    await waitFor(() => expect(document.querySelector("[data-plan-uses]")).toBeNull());
    expect(calls("providers.setAccountPlace")).toEqual([]);
    expect(screen.getByRole("switch", { name: /^Chat:/ })).toBeChecked();
  });
});

describe("moving an account in the list", () => {
  it("within its provider writes the provider's account order, and nothing about where it is used", async () => {
    const PRO = { ...CLAUDE, id: "anthropic:pro", customName: "Pro" };
    usedFor = { ...USED_FOR, "anthropic:pro": USED_FOR["anthropic:max"] };
    // Two Claude sign-ins used the same way are a group, whose line is said once, so the page has fewer panels than rows.
    answer([CLAUDE, PRO, CHATGPT, KEY]);
    render(<ProvidersSection />);
    await waitFor(() => expect(document.querySelectorAll("[data-routing-row]").length).toBe(4));
    fireEvent.keyDown(screen.getByRole("button", { name: "Reorder Pro, or press for options" }), { key: "ArrowUp", altKey: true });
    await waitFor(() =>
      expect(calls("providers.setAccountOrder")).toEqual([{ provider: "anthropic", order: ["anthropic:pro", "anthropic:max"] }]),
    );
    expect(calls("providers.setAccountPlace")).toEqual([]);
    expect(state.routing.setTable).not.toHaveBeenCalled();
  });

  it("onto another provider writes the routing store's provider order", async () => {
    await renderPage();
    fireEvent.keyDown(screen.getByRole("button", { name: "Reorder OpenAI, or press for options" }), { key: "ArrowUp", altKey: true });
    await waitFor(() => expect(state.routing.setTable).toHaveBeenCalled());
    expect(state.routing.setTable.mock.calls[0][0]).toMatchObject({ providerOrder: ["anthropic", "openai", "openai-codex"] });
  });
});

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("Used for save queue in the account window", () => {
  /** Install a controllable server mock where each setAccountPlace call pauses until released and updates `live`. */
  function setupQueuedServer(
    initial: Record<string, { stepOpen: boolean; rows: Row[] }>,
    rows: Row[] = [CLAUDE, CHATGPT, KEY],
    opts?: {
      onReadUsedFor?: (
        profileId: string,
        readCountForProfile: number,
        liveEntry: { stepOpen: boolean; rows: Row[] },
      ) => { ok: boolean; payload?: unknown; error?: { message: string } } | undefined;
    },
  ) {
    const live: Record<string, { stepOpen: boolean; rows: Row[] }> = JSON.parse(JSON.stringify(initial));
    const readsByProfile: Record<string, number> = {};
    const pendingWrites: Array<{
      profileId: string;
      kind: string;
      place: string;
      shown?: string;
      finish: (opts?: { ok?: boolean; error?: string; details?: Record<string, unknown> }) => void;
    }> = [];

    state.request.mockImplementation(async (method: string, params: Record<string, unknown> = {}) => {
      if (method === "onboard.status") {
        return { ok: true, payload: { providers: rows, accountOrder: { anthropic: ["anthropic:max"] } } };
      }
      if (method === "config.get") return { ok: true, payload: { config: {} } };
      if (method === "providers.usedFor") {
        const pid = String(params.profileId);
        const found = live[pid];
        readsByProfile[pid] = (readsByProfile[pid] ?? 0) + 1;
        if (found && opts?.onReadUsedFor) {
          const override = opts.onReadUsedFor(pid, readsByProfile[pid], found);
          if (override) return override;
        }
        return found
          ? { ok: true, payload: { ok: true, profileId: pid, ...JSON.parse(JSON.stringify(found)) } }
          : { ok: false, error: { message: "unknown" } };
      }
      if (method === "providers.setAccountPlace") {
        const gate = deferred<{ ok?: boolean; error?: string; details?: Record<string, unknown> }>();
        const profileId = String(params.profileId);
        const kind = String(params.kind);
        const place = String(params.place);
        const shown = typeof params.shown === "string" ? params.shown : undefined;
        pendingWrites.push({
          profileId,
          kind,
          place,
          ...(shown ? { shown } : {}),
          finish: (opts = { ok: true }) => gate.resolve(opts),
        });
        const outcome = await gate.promise;
        if (outcome.ok === false) {
          return {
            ok: false,
            error: {
              message: outcome.error ?? "refused by runtime",
              ...(outcome.details ? { details: outcome.details } : {}),
            },
          };
        }
        const entry = live[profileId];
        if (entry) {
          entry.rows = entry.rows.map((r) => (r.kind === kind ? { ...r, place, routable: place === "routable" } : r));
        }
        return { ok: true, payload: { ok: true, profileId, kind, place, clearedAllowed: [] } };
      }
      if (method === "models.purposes") return { ok: true, payload: purposes };
      return { ok: true, payload: {} };
    });

    return { live, pendingWrites };
  }

  it("queues two quick switches, keeps the second showing the person's choice through the first read-back, and saves them in order", async () => {
    const { pendingWrites } = setupQueuedServer({
      ...USED_FOR,
      "anthropic:max": {
        stepOpen: false,
        rows: [
          wire("chat", true, "in_your_plan"),
          wire("image-description", true, "in_your_plan"),
          wire("pdf-reading", false, "in_your_plan"),
        ],
      },
    });
    render(<ProvidersSection />);
    await waitFor(() => expect(calls("providers.usedFor").length).toBeGreaterThanOrEqual(3));
    const claudePanel = await openAccount("anthropic:max");

    const chatSwitch = within(claudePanel).getByRole("switch", { name: /^Chat:/ });
    const pdfSwitch = within(claudePanel).getByRole("switch", { name: /^Reading PDFs:/ });

    // Click first switch off -> starts saving.
    fireEvent.click(chatSwitch);
    await waitFor(() => expect(pendingWrites).toHaveLength(1));
    expect(pendingWrites[0]).toMatchObject({ profileId: "anthropic:max", kind: "chat", place: "not_routable" });

    // While first save is in flight, second switch is NOT dimmed and accepts a click immediately.
    expect(pdfSwitch).not.toBeDisabled();
    fireEvent.click(pdfSwitch);
    expect(pdfSwitch).toHaveAttribute("aria-checked", "true");
    // Second write waits for the first to finish.
    expect(pendingWrites).toHaveLength(1);

    // First write finishes and triggers readUsedFor (which still reports pdf-reading=false):
    // pdfSwitch must keep showing the person's choice (true) while its queued write starts and runs.
    pendingWrites[0].finish({ ok: true });
    await waitFor(() => expect(pendingWrites).toHaveLength(2));
    expect(pendingWrites[1]).toMatchObject({ profileId: "anthropic:max", kind: "pdf-reading", place: "routable" });
    expect(within(panel("anthropic:max")!).getByRole("switch", { name: /^Reading PDFs:/ })).toHaveAttribute("aria-checked", "true");

    pendingWrites[1].finish({ ok: true });
    await waitFor(() => {
      expect(within(panel("anthropic:max")!).getByRole("switch", { name: /^Chat:/ })).toHaveAttribute("aria-checked", "false");
      expect(within(panel("anthropic:max")!).getByRole("switch", { name: /^Reading PDFs:/ })).toHaveAttribute("aria-checked", "true");
    });
  });

  it("queues a switch clicked during paid-extra Allow through the same queue in order", async () => {
    const { pendingWrites } = setupQueuedServer({
      ...USED_FOR,
      "anthropic:max": {
        stepOpen: false,
        rows: [
          wire("chat", false, "plan_can_cost_extra"),
          wire("image-description", false, "plan_can_cost_extra"),
          wire("pdf-reading", true, "in_your_plan"),
        ],
      },
    });
    render(<ProvidersSection />);
    await waitFor(() => expect(calls("providers.usedFor").length).toBeGreaterThanOrEqual(3));
    const claudePanel = await openAccount("anthropic:max");

    // Click Allow -> confirm billing dialog -> starts saving chat, then image-description.
    fireEvent.click(within(claudePanel).getByRole("button", { name: "Allow" }));
    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Allow" }));

    await waitFor(() => expect(pendingWrites).toHaveLength(1));
    expect(pendingWrites[0]).toMatchObject({ kind: "chat", place: "routable" });

    // While Allow is saving chat, click Reading PDFs off -> not disabled, queued behind Allow's writes.
    const pdfSwitch = within(panel("anthropic:max")!).getByRole("switch", { name: /^Reading PDFs:/ });
    expect(pdfSwitch).not.toBeDisabled();
    fireEvent.click(pdfSwitch);
    expect(pdfSwitch).toHaveAttribute("aria-checked", "false");

    pendingWrites[0].finish({ ok: true });
    await waitFor(() => expect(pendingWrites).toHaveLength(2));
    expect(pendingWrites[1]).toMatchObject({ kind: "image-description", place: "routable" });

    pendingWrites[1].finish({ ok: true });
    await waitFor(() => expect(pendingWrites).toHaveLength(3));
    expect(pendingWrites[2]).toMatchObject({ kind: "pdf-reading", place: "not_routable" });

    pendingWrites[2].finish({ ok: true });
    await waitFor(() =>
      expect(calls("providers.setAccountPlace")).toEqual([
        { profileId: "anthropic:max", kind: "chat", place: "routable", shown: "plan_can_cost_extra" },
        { profileId: "anthropic:max", kind: "image-description", place: "routable", shown: "plan_can_cost_extra" },
        { profileId: "anthropic:max", kind: "pdf-reading", place: "not_routable" },
      ]),
    );
  });

  it("continues the queue after a refused switch, reverting only the refused one while keeping the queued switch on", async () => {
    const { pendingWrites } = setupQueuedServer({
      ...USED_FOR,
      "anthropic:max": {
        stepOpen: false,
        rows: [
          wire("chat", true, "in_your_plan"),
          wire("pdf-reading", false, "in_your_plan"),
        ],
      },
    });
    render(<ProvidersSection />);
    await waitFor(() => expect(calls("providers.usedFor").length).toBeGreaterThanOrEqual(3));
    const claudePanel = await openAccount("anthropic:max");

    fireEvent.click(within(claudePanel).getByRole("switch", { name: /^Chat:/ }));
    await waitFor(() => expect(pendingWrites).toHaveLength(1));

    fireEvent.click(within(claudePanel).getByRole("switch", { name: /^Reading PDFs:/ }));
    expect(within(claudePanel).getByRole("switch", { name: /^Reading PDFs:/ })).toHaveAttribute("aria-checked", "true");

    // First write is refused -> error toast shown, chat reverts to true, queued pdf-reading still runs and saves!
    pendingWrites[0].finish({ ok: false, error: "chat cannot be disabled" });
    await waitFor(() => expect(pendingWrites).toHaveLength(2));
    expect(state.toast.error).toHaveBeenCalledWith("Couldn't save that: chat cannot be disabled");
    expect(within(panel("anthropic:max")!).getByRole("switch", { name: /^Chat:/ })).toHaveAttribute("aria-checked", "true");
    expect(within(panel("anthropic:max")!).getByRole("switch", { name: /^Reading PDFs:/ })).toHaveAttribute("aria-checked", "true");

    pendingWrites[1].finish({ ok: true });
    await waitFor(() =>
      expect(within(panel("anthropic:max")!).getByRole("switch", { name: /^Reading PDFs:/ })).toHaveAttribute("aria-checked", "true"),
    );
  });

  it("keeps saving a queued click for the original account after closing its window or opening another account", async () => {
    const { pendingWrites } = setupQueuedServer({
      ...USED_FOR,
      "anthropic:max": {
        stepOpen: false,
        rows: [
          wire("chat", true, "in_your_plan"),
          wire("pdf-reading", false, "in_your_plan"),
        ],
      },
    });
    render(<ProvidersSection />);
    await waitFor(() => expect(calls("providers.usedFor").length).toBeGreaterThanOrEqual(3));
    const claudePanel = await openAccount("anthropic:max");

    fireEvent.click(within(claudePanel).getByRole("switch", { name: /^Chat:/ }));
    await waitFor(() => expect(pendingWrites).toHaveLength(1));
    fireEvent.click(within(claudePanel).getByRole("switch", { name: /^Reading PDFs:/ }));

    // Close the account window and open another account while the first save is still in flight.
    fireEvent.click(document.querySelector("[data-test-modal-close]") as HTMLElement);
    await waitFor(() => expect(panel("anthropic:max")).toBeNull());
    await openAccount("openai-codex:plus");

    // Release first write -> second write must still save to anthropic:max, never openai-codex:plus.
    pendingWrites[0].finish({ ok: true });
    await waitFor(() => expect(pendingWrites).toHaveLength(2));
    expect(pendingWrites[1]).toMatchObject({ profileId: "anthropic:max", kind: "pdf-reading", place: "routable" });
    pendingWrites[1].finish({ ok: true });
    await waitFor(() =>
      expect(calls("providers.setAccountPlace")).toEqual([
        { profileId: "anthropic:max", kind: "chat", place: "not_routable" },
        { profileId: "anthropic:max", kind: "pdf-reading", place: "routable", shown: "not_asked" },
      ]),
    );
  });

  it("never saves a billable click when its question is answered no or closed, and still saves the next click", async () => {
    const { pendingWrites } = setupQueuedServer(USED_FOR);
    render(<ProvidersSection />);
    await waitFor(() => expect(calls("providers.usedFor").length).toBeGreaterThanOrEqual(3));
    const keyPanel = await openAccount("openai:default");

    // Start one save (turning Spoken replies off does not bill).
    fireEvent.click(within(keyPanel).getByRole("switch", { name: /^Spoken replies:/ }));
    await waitFor(() => expect(pendingWrites).toHaveLength(1));

    // Click billable Chat ON while Spoken replies is saving -> asks first, does NOT enqueue yet.
    fireEvent.click(within(keyPanel).getByRole("switch", { name: /^Chat:/ }));
    const dialog = await screen.findByRole("alertdialog");
    // Answer no -> Chat stays off and is never saved.
    fireEvent.click(within(dialog).getByRole("button", { name: "Keep it for when I pick it" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(within(keyPanel).getByRole("switch", { name: /^Chat:/ })).toHaveAttribute("aria-checked", "false");

    // Next click (Memory search off) queues and saves cleanly after Spoken replies.
    fireEvent.click(within(keyPanel).getByRole("switch", { name: /^Memory search:/ }));
    pendingWrites[0].finish({ ok: true });
    await waitFor(() => expect(pendingWrites).toHaveLength(2));
    expect(pendingWrites[1]).toMatchObject({ profileId: "openai:default", kind: "embedding", place: "not_routable" });
    pendingWrites[1].finish({ ok: true });

    await waitFor(() =>
      expect(calls("providers.setAccountPlace")).toEqual([
        { profileId: "openai:default", kind: "spoken-replies", place: "not_routable" },
        { profileId: "openai:default", kind: "embedding", place: "not_routable" },
      ]),
    );
  });

  it("saves nothing for a billable click if the account window closes while its confirmation question is open", async () => {
    const { pendingWrites } = setupQueuedServer(USED_FOR);
    render(<ProvidersSection />);
    await waitFor(() => expect(calls("providers.usedFor").length).toBeGreaterThanOrEqual(3));
    const keyPanel = await openAccount("openai:default");

    // Start a non-billable save, then open the billing question for Chat.
    fireEvent.click(within(keyPanel).getByRole("switch", { name: /^Spoken replies:/ }));
    await waitFor(() => expect(pendingWrites).toHaveLength(1));
    fireEvent.click(within(keyPanel).getByRole("switch", { name: /^Chat:/ }));
    await screen.findByRole("alertdialog");

    // Close the account window while the billing dialog is still open.
    fireEvent.click(document.querySelector("[data-test-modal-close]") as HTMLElement);
    await waitFor(() => expect(panel("openai:default")).toBeNull());
    expect(screen.queryByRole("alertdialog")).toBeNull();

    // Finish the already-started write -> nothing is ever saved for Chat.
    pendingWrites[0].finish({ ok: true });
    await new Promise((r) => setTimeout(r, 20));
    expect(calls("providers.setAccountPlace")).toEqual([
      { profileId: "openai:default", kind: "spoken-replies", place: "not_routable" },
    ]);
  });

  it("freezes the paid-extra Allow list when its question opens so a row switched off during save does not join it", async () => {
    const { pendingWrites } = setupQueuedServer({
      ...USED_FOR,
      "anthropic:max": {
        stepOpen: false,
        rows: [
          wire("chat", false, "plan_can_cost_extra", { canBill: true }),
          wire("image-generation", true, "plan_can_cost_extra", { canBill: true }),
        ],
      },
    });
    render(<ProvidersSection />);
    await waitFor(() => expect(calls("providers.usedFor").length).toBeGreaterThanOrEqual(3));
    const claudePanel = await openAccount("anthropic:max");

    // Switch Making images off, then open the Allow question while that save is still in flight.
    fireEvent.click(within(claudePanel).getByRole("switch", { name: /^Making images:/, hidden: true }));
    await waitFor(() => expect(pendingWrites).toHaveLength(1));

    const readsBefore = calls("providers.usedFor").length;
    fireEvent.click(claudePanel.querySelector('[data-paid-extra-allow="anthropic:max"]') as HTMLElement);
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog.textContent).toContain("Chat, on Claude");
    expect(dialog.textContent).not.toContain("Making images");

    // Finish the Making images off-save so its read-back marks Making images held.
    pendingWrites[0].finish({ ok: true });
    await waitFor(() => expect(calls("providers.usedFor").length).toBeGreaterThanOrEqual(readsBefore + 1));

    // The open dialog keeps the exact list from when it opened and confirming saves only Chat.
    const openDialog = screen.getByRole("alertdialog");
    expect(openDialog.textContent).toContain("Chat, on Claude");
    expect(openDialog.textContent).not.toContain("Making images");

    fireEvent.click(within(openDialog).getByRole("button", { name: "Allow" }));
    await waitFor(() => expect(pendingWrites).toHaveLength(2));
    pendingWrites[1].finish({ ok: true });
    await waitFor(() => expect(calls("providers.usedFor").length).toBeGreaterThanOrEqual(readsBefore + 2));

    expect(calls("providers.setAccountPlace")).toEqual([
      { profileId: "anthropic:max", kind: "image-generation", place: "not_routable" },
      { profileId: "anthropic:max", kind: "chat", place: "routable", shown: "plan_can_cost_extra" },
    ]);
    expect(within(claudePanel).getByRole("switch", { name: /^Chat:/ })).toHaveAttribute("aria-checked", "true");
    expect(within(claudePanel).getByRole("switch", { name: /^Making images:/ })).toHaveAttribute("aria-checked", "false");
  });

  it("skips a use in the frozen paid-extra Allow list if it no longer needs allowing when confirmed", async () => {
    const { live, pendingWrites } = setupQueuedServer({
      ...USED_FOR,
      "anthropic:max": {
        stepOpen: false,
        rows: [
          wire("chat", false, "plan_can_cost_extra", { canBill: true }),
          wire("image-generation", false, "plan_can_cost_extra", { canBill: true }),
          wire("pdf-reading", true, "in_your_plan"),
        ],
      },
    });
    render(<ProvidersSection />);
    await waitFor(() => expect(calls("providers.usedFor").length).toBeGreaterThanOrEqual(3));
    const claudePanel = await openAccount("anthropic:max");

    fireEvent.click(within(claudePanel).getByRole("switch", { name: /^Reading PDFs:/ }));
    await waitFor(() => expect(pendingWrites).toHaveLength(1));

    const readsBefore = calls("providers.usedFor").length;
    fireEvent.click(claudePanel.querySelector('[data-paid-extra-allow="anthropic:max"]') as HTMLElement);
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog.textContent).toContain("Chat and Making images, on Claude");

    // While the dialog is open, Chat becomes allowed on the server before the read-back arrives.
    live["anthropic:max"].rows = live["anthropic:max"].rows.map((r) =>
      r.kind === "chat" ? { ...r, place: "routable", routable: true } : r,
    );
    pendingWrites[0].finish({ ok: true });
    await waitFor(() => expect(calls("providers.usedFor").length).toBeGreaterThanOrEqual(readsBefore + 1));

    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Allow" }));
    await waitFor(() => expect(pendingWrites).toHaveLength(2));
    pendingWrites[1].finish({ ok: true });
    await waitFor(() => expect(calls("providers.usedFor").length).toBeGreaterThanOrEqual(readsBefore + 2));

    expect(calls("providers.setAccountPlace")).toEqual([
      { profileId: "anthropic:max", kind: "pdf-reading", place: "not_routable" },
      { profileId: "anthropic:max", kind: "image-generation", place: "routable", shown: "plan_can_cost_extra" },
    ]);
  });

  it("keeps a use named in the paid-extra Allow question off if it is switched off before confirming", async () => {
    const { live, pendingWrites } = setupQueuedServer({
      ...USED_FOR,
      "anthropic:max": {
        stepOpen: false,
        rows: [
          wire("chat", false, "plan_can_cost_extra", { canBill: true }),
          wire("image-generation", false, "plan_can_cost_extra", { canBill: true }),
          wire("pdf-reading", true, "in_your_plan"),
        ],
      },
    });
    render(<ProvidersSection />);
    await waitFor(() => expect(calls("providers.usedFor").length).toBeGreaterThanOrEqual(3));
    const claudePanel = await openAccount("anthropic:max");

    fireEvent.click(within(claudePanel).getByRole("switch", { name: /^Reading PDFs:/ }));
    await waitFor(() => expect(pendingWrites).toHaveLength(1));

    const readsBefore = calls("providers.usedFor").length;
    fireEvent.click(claudePanel.querySelector('[data-paid-extra-allow="anthropic:max"]') as HTMLElement);
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog.textContent).toContain("Chat and Making images, on Claude");

    // A read-back arrives with Making images enabled, and the person switches Making images off before confirming Allow.
    live["anthropic:max"].rows = live["anthropic:max"].rows.map((r) =>
      r.kind === "image-generation" ? { ...r, place: "routable", routable: true } : r,
    );
    pendingWrites[0].finish({ ok: true });
    await waitFor(() => expect(calls("providers.usedFor").length).toBeGreaterThanOrEqual(readsBefore + 1));

    fireEvent.click(within(claudePanel).getByRole("switch", { name: /^Making images:/, hidden: true }));
    await waitFor(() => expect(pendingWrites).toHaveLength(2));
    pendingWrites[1].finish({ ok: true });
    await waitFor(() => expect(calls("providers.usedFor").length).toBeGreaterThanOrEqual(readsBefore + 2));

    // Confirming the still-open Allow dialog saves only Chat and leaves Making images off.
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Allow" }));
    await waitFor(() => expect(pendingWrites).toHaveLength(3));
    pendingWrites[2].finish({ ok: true });
    await waitFor(() => expect(calls("providers.usedFor").length).toBeGreaterThanOrEqual(readsBefore + 3));

    expect(calls("providers.setAccountPlace")).toEqual([
      { profileId: "anthropic:max", kind: "pdf-reading", place: "not_routable" },
      { profileId: "anthropic:max", kind: "image-generation", place: "not_routable" },
      { profileId: "anthropic:max", kind: "chat", place: "routable", shown: "plan_can_cost_extra" },
    ]);
    expect(within(claudePanel).getByRole("switch", { name: /^Chat:/ })).toHaveAttribute("aria-checked", "true");
    expect(within(claudePanel).getByRole("switch", { name: /^Making images:/ })).toHaveAttribute("aria-checked", "false");
  });

  it("honours Allow over an off-click queued before the question opened by cancelling the waiting off", async () => {
    const { pendingWrites } = setupQueuedServer({
      ...USED_FOR,
      "anthropic:max": {
        stepOpen: false,
        rows: [wire("image-generation", false, "plan_can_cost_extra", { canBill: true })],
      },
    });
    render(<ProvidersSection />);
    await waitFor(() => expect(calls("providers.usedFor").length).toBeGreaterThanOrEqual(3));
    const claudePanel = await openAccount("anthropic:max");

    // 1. Switch Making images on and confirm -> save is in flight.
    fireEvent.click(within(claudePanel).getByRole("switch", { name: /^Making images:/ }));
    const firstDialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(firstDialog).getByRole("button", { name: "Allow" }));
    await waitFor(() => expect(pendingWrites).toHaveLength(1));
    expect(pendingWrites[0]).toMatchObject({ kind: "image-generation", place: "routable" });

    // 2. Switch Making images off again while the on-save is still running -> off waits in the queue.
    fireEvent.click(within(claudePanel).getByRole("switch", { name: /^Making images:/ }));
    expect(within(claudePanel).getByRole("switch", { name: /^Making images:/ })).toHaveAttribute("aria-checked", "false");

    // 3. Click Allow -> question names Making images (the off came before the question).
    const readsBefore = calls("providers.usedFor").length;
    fireEvent.click(claudePanel.querySelector('[data-paid-extra-allow="anthropic:max"]') as HTMLElement);
    const allowDialog = await screen.findByRole("alertdialog");
    expect(allowDialog.textContent).toContain("Making images, on Claude");

    // 4. Confirm Allow while the off is still waiting -> cancels the waiting off and keeps the running on.
    fireEvent.click(within(allowDialog).getByRole("button", { name: "Allow" }));
    expect(within(claudePanel).getByRole("switch", { name: /^Making images:/ })).toHaveAttribute("aria-checked", "true");

    // Finish the running on-save; no off-save runs afterwards and Making images stays on.
    pendingWrites[0].finish({ ok: true });
    await waitFor(() => expect(calls("providers.usedFor").length).toBeGreaterThanOrEqual(readsBefore + 1));
    await new Promise((r) => setTimeout(r, 20));

    expect(calls("providers.setAccountPlace")).toEqual([
      { profileId: "anthropic:max", kind: "image-generation", place: "routable", shown: "plan_can_cost_extra" },
    ]);
    expect(within(claudePanel).getByRole("switch", { name: /^Making images:/ })).toHaveAttribute("aria-checked", "true");
  });

  it("re-reads before sending a waiting switch-on, shows the fresh billable state, tells the person, and asks on the next click", async () => {
    let preSendChangedToBillable = false;
    const { pendingWrites } = setupQueuedServer(
      {
        ...USED_FOR,
        "anthropic:max": {
          stepOpen: false,
          rows: [
            wire("pdf-reading", true, "in_your_plan"),
            wire("image-generation", false, "in_your_plan", { canBill: false }),
          ],
        },
      },
      [CLAUDE, CHATGPT, KEY],
      {
        onReadUsedFor: (pid, count, liveEntry) => {
          // Read 1: initial page load. Read 2: after pdf-reading save (still old). Read 3: pre-send check sees paid extra!
          if (pid === "anthropic:max" && count >= 3) {
            preSendChangedToBillable = true;
            return {
              ok: true,
              payload: {
                ok: true,
                profileId: pid,
                stepOpen: false,
                rows: liveEntry.rows.map((r) =>
                  r.kind === "image-generation"
                    ? wire("image-generation", false, "plan_can_cost_extra", { canBill: true })
                    : r,
                ),
              },
            };
          }
          return undefined;
        },
      },
    );
    render(<ProvidersSection />);
    await waitFor(() => expect(calls("providers.usedFor").length).toBeGreaterThanOrEqual(3));
    const claudePanel = await openAccount("anthropic:max");

    fireEvent.click(within(claudePanel).getByRole("switch", { name: /^Reading PDFs:/ }));
    await waitFor(() => expect(pendingWrites).toHaveLength(1));

    // Making images is queued without a dialog because the page currently says it cannot bill.
    fireEvent.click(within(claudePanel).getByRole("switch", { name: /^Making images:/ }));
    expect(screen.queryByRole("alertdialog")).toBeNull();

    // Finish write 1 -> pre-send check sees Making images can bill now -> does NOT save, updates row, tells the person.
    pendingWrites[0].finish({ ok: true });
    await waitFor(() =>
      expect(state.toast.error).toHaveBeenCalledWith(
        "Making images on Claude can add to a bill now, so this wasn't switched on. Switch it on again to allow it.",
      ),
    );
    expect(preSendChangedToBillable).toBe(true);
    expect(calls("providers.setAccountPlace")).toEqual([
      { profileId: "anthropic:max", kind: "pdf-reading", place: "not_routable" },
    ]);
    expect(within(claudePanel).getByRole("switch", { name: /^Making images:/ })).toHaveAttribute("aria-checked", "false");
    expect(
      within(claudePanel.querySelector('[data-used-for-kind="image-generation"]') as HTMLElement).getByText(
        "Plan, can cost extra",
      ),
    ).toBeInTheDocument();

    // Clicking Making images again now opens the billing confirmation question.
    fireEvent.click(within(claudePanel).getByRole("switch", { name: /^Making images:/ }));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog.textContent).toContain("Making images, on Claude");
  });

  it("keeps the rows and switch off with a notice when the pre-send check fails for a waiting switch-on", async () => {
    const { pendingWrites } = setupQueuedServer(
      {
        ...USED_FOR,
        "anthropic:max": {
          stepOpen: false,
          rows: [
            wire("pdf-reading", true, "in_your_plan"),
            wire("image-generation", false, "in_your_plan", { canBill: false }),
          ],
        },
      },
      [CLAUDE, CHATGPT, KEY],
      {
        onReadUsedFor: (pid, count) => {
          if (pid === "anthropic:max" && count === 3) {
            return { ok: false, error: { message: "gateway timeout" } };
          }
          return undefined;
        },
      },
    );
    render(<ProvidersSection />);
    await waitFor(() => expect(calls("providers.usedFor").length).toBeGreaterThanOrEqual(3));
    const claudePanel = await openAccount("anthropic:max");

    fireEvent.click(within(claudePanel).getByRole("switch", { name: /^Reading PDFs:/ }));
    await waitFor(() => expect(pendingWrites).toHaveLength(1));
    fireEvent.click(within(claudePanel).getByRole("switch", { name: /^Making images:/ }));

    pendingWrites[0].finish({ ok: true });
    await waitFor(() =>
      expect(state.toast.error).toHaveBeenCalledWith(
        "Couldn't check whether making images on Claude can add to a bill, so this wasn't switched on. Try again.",
      ),
    );
    expect(calls("providers.setAccountPlace")).toEqual([
      { profileId: "anthropic:max", kind: "pdf-reading", place: "not_routable" },
    ]);
    // Rows stay visible and Making images shows off (as last confirmed).
    expect(within(claudePanel).getByRole("switch", { name: /^Making images:/ })).toHaveAttribute("aria-checked", "false");
    expect(within(claudePanel).getByRole("switch", { name: /^Reading PDFs:/ })).toHaveAttribute("aria-checked", "false");
  });

  it("skips saving with no notice when the pre-send check finds the use already on", async () => {
    const { pendingWrites } = setupQueuedServer(
      {
        ...USED_FOR,
        "anthropic:max": {
          stepOpen: false,
          rows: [
            wire("pdf-reading", true, "in_your_plan"),
            wire("image-generation", false, "in_your_plan", { canBill: false }),
          ],
        },
      },
      [CLAUDE, CHATGPT, KEY],
      {
        onReadUsedFor: (pid, count, liveEntry) => {
          if (pid === "anthropic:max" && count >= 3) {
            return {
              ok: true,
              payload: {
                ok: true,
                profileId: pid,
                stepOpen: false,
                rows: liveEntry.rows.map((r) =>
                  r.kind === "image-generation" ? wire("image-generation", true, "in_your_plan") : r,
                ),
              },
            };
          }
          return undefined;
        },
      },
    );
    render(<ProvidersSection />);
    await waitFor(() => expect(calls("providers.usedFor").length).toBeGreaterThanOrEqual(3));
    const claudePanel = await openAccount("anthropic:max");

    fireEvent.click(within(claudePanel).getByRole("switch", { name: /^Reading PDFs:/ }));
    await waitFor(() => expect(pendingWrites).toHaveLength(1));
    fireEvent.click(within(claudePanel).getByRole("switch", { name: /^Making images:/ }));

    const readsBefore = calls("providers.usedFor").length;
    pendingWrites[0].finish({ ok: true });
    await waitFor(() => expect(calls("providers.usedFor").length).toBeGreaterThanOrEqual(readsBefore + 2));
    await new Promise((r) => setTimeout(r, 20));

    expect(calls("providers.setAccountPlace")).toEqual([
      { profileId: "anthropic:max", kind: "pdf-reading", place: "not_routable" },
    ]);
    expect(state.toast.error).not.toHaveBeenCalled();
    expect(within(claudePanel).getByRole("switch", { name: /^Making images:/ })).toHaveAttribute("aria-checked", "true");
  });

  it("treats a use missing from the pre-send check as a failed check without saving", async () => {
    const { pendingWrites } = setupQueuedServer(
      {
        ...USED_FOR,
        "anthropic:max": {
          stepOpen: false,
          rows: [
            wire("pdf-reading", true, "in_your_plan"),
            wire("image-generation", false, "in_your_plan", { canBill: false }),
          ],
        },
      },
      [CLAUDE, CHATGPT, KEY],
      {
        onReadUsedFor: (pid, count, liveEntry) => {
          if (pid === "anthropic:max" && count === 3) {
            return {
              ok: true,
              payload: {
                ok: true,
                profileId: pid,
                stepOpen: false,
                rows: liveEntry.rows.filter((r) => r.kind !== "image-generation"),
              },
            };
          }
          return undefined;
        },
      },
    );
    render(<ProvidersSection />);
    await waitFor(() => expect(calls("providers.usedFor").length).toBeGreaterThanOrEqual(3));
    const claudePanel = await openAccount("anthropic:max");

    fireEvent.click(within(claudePanel).getByRole("switch", { name: /^Reading PDFs:/ }));
    await waitFor(() => expect(pendingWrites).toHaveLength(1));
    fireEvent.click(within(claudePanel).getByRole("switch", { name: /^Making images:/ }));

    pendingWrites[0].finish({ ok: true });
    await waitFor(() =>
      expect(state.toast.error).toHaveBeenCalledWith(
        "Couldn't check whether making images on Claude can add to a bill, so this wasn't switched on. Try again.",
      ),
    );
    expect(calls("providers.setAccountPlace")).toEqual([
      { profileId: "anthropic:max", kind: "pdf-reading", place: "not_routable" },
    ]);
    expect(within(claudePanel).getByRole("switch", { name: /^Making images:/ })).toHaveAttribute("aria-checked", "false");
  });

  it("sends a waiting switch-off directly without a pre-send read", async () => {
    let claudeReads = 0;
    const { pendingWrites } = setupQueuedServer(
      {
        ...USED_FOR,
        "anthropic:max": {
          stepOpen: false,
          rows: [
            wire("chat", true, "in_your_plan"),
            wire("pdf-reading", true, "in_your_plan"),
          ],
        },
      },
      [CLAUDE, CHATGPT, KEY],
      {
        onReadUsedFor: (pid, count) => {
          if (pid === "anthropic:max") claudeReads = count;
          return undefined;
        },
      },
    );
    render(<ProvidersSection />);
    await waitFor(() => expect(calls("providers.usedFor").length).toBeGreaterThanOrEqual(3));
    const claudePanel = await openAccount("anthropic:max");

    fireEvent.click(within(claudePanel).getByRole("switch", { name: /^Chat:/ }));
    await waitFor(() => expect(pendingWrites).toHaveLength(1));
    fireEvent.click(within(claudePanel).getByRole("switch", { name: /^Reading PDFs:/ }));

    // Finish write 1 -> write 1 does 1 read-back (count=2), then write 2 starts immediately with NO pre-send read.
    pendingWrites[0].finish({ ok: true });
    await waitFor(() => expect(pendingWrites).toHaveLength(2));
    expect(pendingWrites[1]).toMatchObject({ profileId: "anthropic:max", kind: "pdf-reading", place: "not_routable" });
    expect(claudeReads).toBe(2);

    pendingWrites[1].finish({ ok: true });
    await waitFor(() =>
      expect(calls("providers.setAccountPlace")).toEqual([
        { profileId: "anthropic:max", kind: "chat", place: "not_routable" },
        { profileId: "anthropic:max", kind: "pdf-reading", place: "not_routable" },
      ]),
    );
  });

  it("keeps a switch-off after a queued switch-on even when the page row still shows off", async () => {
    const { pendingWrites } = setupQueuedServer({
      ...USED_FOR,
      "anthropic:max": {
        stepOpen: false,
        rows: [
          wire("pdf-reading", true, "in_your_plan"),
          wire("chat", false, "in_your_plan"),
        ],
      },
    });
    render(<ProvidersSection />);
    await waitFor(() => expect(calls("providers.usedFor").length).toBeGreaterThanOrEqual(3));
    const claudePanel = await openAccount("anthropic:max");

    fireEvent.click(within(claudePanel).getByRole("switch", { name: /^Reading PDFs:/ }));
    await waitFor(() => expect(pendingWrites).toHaveLength(1));

    // Switch Chat on (queued), then switch Chat off while its page row still says off -> switch-off still sends.
    fireEvent.click(within(claudePanel).getByRole("switch", { name: /^Chat:/ }));
    fireEvent.click(within(claudePanel).getByRole("switch", { name: /^Chat:/ }));

    pendingWrites[0].finish({ ok: true });
    await waitFor(() => expect(pendingWrites).toHaveLength(2));
    expect(pendingWrites[1]).toMatchObject({ profileId: "anthropic:max", kind: "chat", place: "not_routable" });
    pendingWrites[1].finish({ ok: true });
    await waitFor(() =>
      expect(calls("providers.setAccountPlace")).toEqual([
        { profileId: "anthropic:max", kind: "pdf-reading", place: "not_routable" },
        { profileId: "anthropic:max", kind: "chat", place: "not_routable" },
      ]),
    );
  });

  it("uses the waiting choice in paid-extra Allow when an earlier switch-on finishes while a switch-off still waits", async () => {
    const { pendingWrites } = setupQueuedServer({
      ...USED_FOR,
      "anthropic:max": {
        stepOpen: false,
        rows: [
          wire("image-generation", false, "plan_can_cost_extra", { canBill: true }),
          wire("pdf-reading", true, "in_your_plan"),
        ],
      },
    });
    render(<ProvidersSection />);
    await waitFor(() => expect(calls("providers.usedFor").length).toBeGreaterThanOrEqual(3));
    const claudePanel = await openAccount("anthropic:max");

    // 1. Switch Making images on (confirmed) -> write 1 in flight.
    fireEvent.click(within(claudePanel).getByRole("switch", { name: /^Making images:/ }));
    const firstDialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(firstDialog).getByRole("button", { name: "Allow" }));
    await waitFor(() => expect(pendingWrites).toHaveLength(1));

    // 2. Queue Reading PDFs off, then Making images off behind it.
    fireEvent.click(within(claudePanel).getByRole("switch", { name: /^Reading PDFs:/ }));
    fireEvent.click(within(claudePanel).getByRole("switch", { name: /^Making images:/ }));

    // 3. Open Allow -> names Making images.
    const readsBefore = calls("providers.usedFor").length;
    fireEvent.click(claudePanel.querySelector('[data-paid-extra-allow="anthropic:max"]') as HTMLElement);
    const allowDialog = await screen.findByRole("alertdialog");
    expect(allowDialog.textContent).toContain("Making images, on Claude");

    // 4. Write 1 (Making images on) finishes while the dialog is open: row now says on, while Making images off still waits behind Reading PDFs.
    pendingWrites[0].finish({ ok: true });
    await waitFor(() => expect(pendingWrites).toHaveLength(2));
    expect(pendingWrites[1]).toMatchObject({ kind: "pdf-reading", place: "not_routable" });
    await waitFor(() => expect(calls("providers.usedFor").length).toBeGreaterThanOrEqual(readsBefore + 1));

    // 5. Confirm Allow -> cancels the waiting Making images off so Making images ends on.
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Allow" }));
    pendingWrites[1].finish({ ok: true });
    await waitFor(() => expect(calls("providers.usedFor").length).toBeGreaterThanOrEqual(readsBefore + 2));
    await new Promise((r) => setTimeout(r, 20));

    expect(calls("providers.setAccountPlace")).toEqual([
      { profileId: "anthropic:max", kind: "image-generation", place: "routable", shown: "plan_can_cost_extra" },
      { profileId: "anthropic:max", kind: "pdf-reading", place: "not_routable" },
    ]);
    expect(within(claudePanel).getByRole("switch", { name: /^Making images:/ })).toHaveAttribute("aria-checked", "true");
  });

  it("shows the fresh pre-send billable row and asks on the next click after closing and reopening the account window", async () => {
    const { pendingWrites } = setupQueuedServer(
      {
        ...USED_FOR,
        "anthropic:max": {
          stepOpen: false,
          rows: [
            wire("pdf-reading", true, "in_your_plan"),
            wire("image-generation", false, "in_your_plan", { canBill: false }),
          ],
        },
      },
      [CLAUDE, CHATGPT, KEY],
      {
        onReadUsedFor: (pid, count, liveEntry) => {
          // Read 1: initial page load. Read 2: after pdf-reading save (still old). Read 3: pre-send check sees paid extra!
          if (pid === "anthropic:max" && count >= 3) {
            return {
              ok: true,
              payload: {
                ok: true,
                profileId: pid,
                stepOpen: false,
                rows: liveEntry.rows.map((r) =>
                  r.kind === "image-generation"
                    ? wire("image-generation", false, "plan_can_cost_extra", { canBill: true })
                    : r,
                ),
              },
            };
          }
          return undefined;
        },
      },
    );
    render(<ProvidersSection />);
    await waitFor(() => expect(calls("providers.usedFor").length).toBeGreaterThanOrEqual(3));
    const claudePanel = await openAccount("anthropic:max");

    fireEvent.click(within(claudePanel).getByRole("switch", { name: /^Reading PDFs:/ }));
    await waitFor(() => expect(pendingWrites).toHaveLength(1));
    fireEvent.click(within(claudePanel).getByRole("switch", { name: /^Making images:/ }));

    // Close the account window while the first save is still in flight.
    fireEvent.click(document.querySelector("[data-test-modal-close]") as HTMLElement);
    await waitFor(() => expect(panel("anthropic:max")).toBeNull());

    // Finish write 1 -> page gets write 1's read-back, then pre-send check finds Making images can bill now.
    pendingWrites[0].finish({ ok: true });
    await waitFor(() =>
      expect(state.toast.error).toHaveBeenCalledWith(
        "Making images on Claude can add to a bill now, so this wasn't switched on. Switch it on again to allow it.",
      ),
    );
    expect(calls("providers.setAccountPlace")).toEqual([
      { profileId: "anthropic:max", kind: "pdf-reading", place: "not_routable" },
    ]);

    // Reopen Claude -> shows the fresh billable row immediately and the very next click asks the billing question.
    const reopened = await openAccount("anthropic:max");
    expect(within(reopened).getByRole("switch", { name: /^Making images:/ })).toHaveAttribute("aria-checked", "false");
    expect(
      within(reopened.querySelector('[data-used-for-kind="image-generation"]') as HTMLElement).getByText(
        "Plan, can cost extra",
      ),
    ).toBeInTheDocument();

    state.toast.error.mockClear();
    fireEvent.click(within(reopened).getByRole("switch", { name: /^Making images:/ }));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog.textContent).toContain("Making images, on Claude");
    expect(state.toast.error).not.toHaveBeenCalled();
  });

  it("shows the use as on when reopening the account window after a pre-send check found it already on", async () => {
    const { pendingWrites } = setupQueuedServer(
      {
        ...USED_FOR,
        "anthropic:max": {
          stepOpen: false,
          rows: [
            wire("pdf-reading", true, "in_your_plan"),
            wire("image-generation", false, "in_your_plan", { canBill: false }),
          ],
        },
      },
      [CLAUDE, CHATGPT, KEY],
      {
        onReadUsedFor: (pid, count, liveEntry) => {
          if (pid === "anthropic:max" && count >= 3) {
            return {
              ok: true,
              payload: {
                ok: true,
                profileId: pid,
                stepOpen: false,
                rows: liveEntry.rows.map((r) =>
                  r.kind === "image-generation" ? wire("image-generation", true, "in_your_plan") : r,
                ),
              },
            };
          }
          return undefined;
        },
      },
    );
    render(<ProvidersSection />);
    await waitFor(() => expect(calls("providers.usedFor").length).toBeGreaterThanOrEqual(3));
    const claudePanel = await openAccount("anthropic:max");

    fireEvent.click(within(claudePanel).getByRole("switch", { name: /^Reading PDFs:/ }));
    await waitFor(() => expect(pendingWrites).toHaveLength(1));
    fireEvent.click(within(claudePanel).getByRole("switch", { name: /^Making images:/ }));

    fireEvent.click(document.querySelector("[data-test-modal-close]") as HTMLElement);
    await waitFor(() => expect(panel("anthropic:max")).toBeNull());

    const readsBefore = calls("providers.usedFor").length;
    pendingWrites[0].finish({ ok: true });
    await waitFor(() => expect(calls("providers.usedFor").length).toBeGreaterThanOrEqual(readsBefore + 2));
    await new Promise((r) => setTimeout(r, 20));

    const reopened = await openAccount("anthropic:max");
    expect(within(reopened).getByRole("switch", { name: /^Making images:/ })).toHaveAttribute("aria-checked", "true");
    expect(state.toast.error).not.toHaveBeenCalled();
  });

  it("shows the fresh pre-send billable row and asks on the next click when another account was opened in between", async () => {
    const { pendingWrites } = setupQueuedServer(
      {
        ...USED_FOR,
        "anthropic:max": {
          stepOpen: false,
          rows: [
            wire("pdf-reading", true, "in_your_plan"),
            wire("image-generation", false, "in_your_plan", { canBill: false }),
          ],
        },
      },
      [CLAUDE, CHATGPT, KEY],
      {
        onReadUsedFor: (pid, count, liveEntry) => {
          if (pid === "anthropic:max" && count >= 3) {
            return {
              ok: true,
              payload: {
                ok: true,
                profileId: pid,
                stepOpen: false,
                rows: liveEntry.rows.map((r) =>
                  r.kind === "image-generation"
                    ? wire("image-generation", false, "plan_can_cost_extra", { canBill: true })
                    : r,
                ),
              },
            };
          }
          return undefined;
        },
      },
    );
    render(<ProvidersSection />);
    await waitFor(() => expect(calls("providers.usedFor").length).toBeGreaterThanOrEqual(3));
    const claudePanel = await openAccount("anthropic:max");

    fireEvent.click(within(claudePanel).getByRole("switch", { name: /^Reading PDFs:/ }));
    await waitFor(() => expect(pendingWrites).toHaveLength(1));
    fireEvent.click(within(claudePanel).getByRole("switch", { name: /^Making images:/ }));

    // Close Claude and open ChatGPT while Claude's first save is still in flight.
    fireEvent.click(document.querySelector("[data-test-modal-close]") as HTMLElement);
    await waitFor(() => expect(panel("anthropic:max")).toBeNull());
    await openAccount("openai-codex:plus");

    pendingWrites[0].finish({ ok: true });
    await waitFor(() =>
      expect(state.toast.error).toHaveBeenCalledWith(
        "Making images on Claude can add to a bill now, so this wasn't switched on. Switch it on again to allow it.",
      ),
    );

    // Return to Claude -> fresh billable row is shown and the next click asks right away.
    fireEvent.click(document.querySelector("[data-test-modal-close]") as HTMLElement);
    await waitFor(() => expect(panel("openai-codex:plus")).toBeNull());
    const reopened = await openAccount("anthropic:max");
    expect(
      within(reopened.querySelector('[data-used-for-kind="image-generation"]') as HTMLElement).getByText(
        "Plan, can cost extra",
      ),
    ).toBeInTheDocument();

    state.toast.error.mockClear();
    fireEvent.click(within(reopened).getByRole("switch", { name: /^Making images:/ }));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog.textContent).toContain("Making images, on Claude");
    expect(state.toast.error).not.toHaveBeenCalled();
  });

  it("replaces a pre-send override when a newer page answer arrives after a save whose rows reached the page before it returned", async () => {
    const profileId = "anthropic:sync-before-return";
    const initialAnswer: UsedForAnswer = {
      profileId,
      stepOpen: false,
      rows: [
        { kind: "pdf-reading", place: "routable", routable: true, phrase: "in_your_plan", canBill: false },
        { kind: "image-generation", place: "not_routable", routable: false, phrase: "in_your_plan", canBill: false },
      ],
    };
    const afterSaveAnswer: UsedForAnswer = {
      profileId,
      stepOpen: false,
      rows: [
        { kind: "pdf-reading", place: "not_routable", routable: false, phrase: "in_your_plan", canBill: false },
        { kind: "image-generation", place: "not_routable", routable: false, phrase: "in_your_plan", canBill: false },
      ],
    };
    const newerPageAnswer: UsedForAnswer = {
      profileId,
      stepOpen: false,
      rows: [
        { kind: "pdf-reading", place: "routable", routable: true, phrase: "in_your_plan", canBill: false },
        { kind: "image-generation", place: "not_routable", routable: false, phrase: "in_your_plan", canBill: false },
      ],
    };

    state.request.mockImplementation(async (method: string) => {
      if (method === "providers.usedFor") {
        return {
          ok: true,
          payload: {
            ok: true,
            profileId,
            stepOpen: false,
            rows: [
              wire("pdf-reading", false, "in_your_plan"),
              wire("image-generation", false, "plan_can_cost_extra", { canBill: true }),
            ],
          },
        };
      }
      return { ok: true, payload: {} };
    });

    const firstWriteGate = deferred<void>();
    const switchCalls: Array<{ kind: string; place: string }> = [];
    const { rerender } = render(
      <UsedForSection
        answer={initialAnswer}
        accountName="Claude"
        biller="Anthropic"
        nameOf={() => undefined}
        onSwitch={async (kind, place) => {
          switchCalls.push({ kind, place });
          await firstWriteGate.promise;
          // Deliver the post-save rows to the page before the save promise returns.
          rerender(
            <UsedForSection
              answer={afterSaveAnswer}
              accountName="Claude"
              biller="Anthropic"
              nameOf={() => undefined}
              onSwitch={async () => undefined}
            />,
          );
        }}
      />,
    );

    // Start write 1 (pdf-reading off), then queue write 2 (image-generation on, non-billable on screen).
    fireEvent.click(screen.getByRole("switch", { name: /^Reading PDFs:/ }));
    await waitFor(() => expect(switchCalls).toHaveLength(1));
    fireEvent.click(screen.getByRole("switch", { name: /^Making images:/ }));

    // Finish write 1: its rows reach the page before onSwitch returns, then write 2's pre-send check blocks.
    firstWriteGate.resolve();
    await waitFor(() =>
      expect(state.toast.error).toHaveBeenCalledWith(
        "Making images on Claude can add to a bill now, so this wasn't switched on. Switch it on again to allow it.",
      ),
    );
    expect(switchCalls).toEqual([{ kind: "pdf-reading", place: "not_routable" }]);
    expect(
      within(document.querySelector('[data-used-for-kind="image-generation"]') as HTMLElement).getByText(
        "Plan, can cost extra",
      ),
    ).toBeInTheDocument();

    // A newer answer arrives from the page: it must replace the pre-send override and show its own rows.
    rerender(
      <UsedForSection
        answer={newerPageAnswer}
        accountName="Claude"
        biller="Anthropic"
        nameOf={() => undefined}
        onSwitch={async () => undefined}
      />,
    );
    await waitFor(() => {
      expect(screen.getByRole("switch", { name: /^Reading PDFs:/ })).toHaveAttribute("aria-checked", "true");
      expect(
        within(document.querySelector('[data-used-for-kind="image-generation"]') as HTMLElement).getByText(
          "In your plan",
        ),
      ).toBeInTheDocument();
    });
  });

  it("handles runtime billing_changed refusal after not_asked with fresh answer, stand-alone message, and next click asking", async () => {
    const { live, pendingWrites } = setupQueuedServer({
      ...USED_FOR,
      "anthropic:max": {
        stepOpen: false,
        rows: [wire("image-generation", false, "in_your_plan", { canBill: false })],
      },
    });
    render(<ProvidersSection />);
    await waitFor(() => expect(calls("providers.usedFor").length).toBeGreaterThanOrEqual(3));
    const claudePanel = await openAccount("anthropic:max");

    // Pre-send read sees in_your_plan, then runtime refuses setAccountPlace because paid extra turned on in between.
    fireEvent.click(within(claudePanel).getByRole("switch", { name: /^Making images:/ }));
    await waitFor(() => expect(pendingWrites).toHaveLength(1));
    expect(pendingWrites[0]).toMatchObject({ profileId: "anthropic:max", kind: "image-generation", place: "routable", shown: "not_asked" });

    live["anthropic:max"].rows = [wire("image-generation", false, "plan_can_cost_extra", { canBill: true })];
    pendingWrites[0].finish({
      ok: false,
      error: "This use bills differently now, so it wasn't switched on. Reload the page and try again.",
      details: { reason: "billing_changed", kind: "image-generation", phrase: "plan_can_cost_extra" },
    });

    await waitFor(() =>
      expect(state.toast.error).toHaveBeenCalledWith(
        "Making images on Claude can add to a bill now, so this wasn't switched on. Switch it on again to allow it.",
      ),
    );
    expect(within(claudePanel).getByRole("switch", { name: /^Making images:/ })).toHaveAttribute("aria-checked", "false");

    // Next click opens the billing dialog with Plan, can cost extra and sends shown: "plan_can_cost_extra".
    fireEvent.click(within(claudePanel).getByRole("switch", { name: /^Making images:/ }));
    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Allow" }));
    await waitFor(() => expect(pendingWrites).toHaveLength(2));
    expect(pendingWrites[1]).toMatchObject({
      profileId: "anthropic:max",
      kind: "image-generation",
      place: "routable",
      shown: "plan_can_cost_extra",
    });
    pendingWrites[1].finish({ ok: true });
    await waitFor(() =>
      expect(within(claudePanel).getByRole("switch", { name: /^Making images:/ })).toHaveAttribute("aria-checked", "true"),
    );
  });

  it("handles runtime billing_changed refusal after a yes with fresh answer, stand-alone changed-terms message, and queued switch sends what the dialog showed", async () => {
    const { live, pendingWrites } = setupQueuedServer({
      ...USED_FOR,
      "anthropic:max": {
        stepOpen: false,
        rows: [
          wire("pdf-reading", true, "in_your_plan"),
          wire("image-generation", false, "pay_per_use", { canBill: true }),
        ],
      },
    });
    render(<ProvidersSection />);
    await waitFor(() => expect(calls("providers.usedFor").length).toBeGreaterThanOrEqual(3));
    const claudePanel = await openAccount("anthropic:max");

    // Start write 1 (pdf-reading off), then confirm Making images under "pay_per_use" while write 1 is in flight.
    fireEvent.click(within(claudePanel).getByRole("switch", { name: /^Reading PDFs:/ }));
    await waitFor(() => expect(pendingWrites).toHaveLength(1));

    fireEvent.click(within(claudePanel).getByRole("switch", { name: /^Making images:/ }));
    const firstDialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(firstDialog).getByRole("button", { name: "Use for making images" }));

    // Write 1's read-back reports Making images is now plan_can_cost_extra, but the queued write MUST send what the question showed ("pay_per_use").
    live["anthropic:max"].rows = [
      wire("pdf-reading", false, "in_your_plan"),
      wire("image-generation", false, "plan_can_cost_extra", { canBill: true }),
    ];
    pendingWrites[0].finish({ ok: true });
    await waitFor(() => expect(pendingWrites).toHaveLength(2));
    expect(pendingWrites[1]).toMatchObject({
      profileId: "anthropic:max",
      kind: "image-generation",
      place: "routable",
      shown: "pay_per_use",
    });

    // Runtime refuses with current phrase plan_can_cost_extra -> stand-alone message (no "Couldn't save that:").
    pendingWrites[1].finish({
      ok: false,
      error: "This use bills differently now, so it wasn't switched on. Reload the page and try again.",
      details: { reason: "billing_changed", kind: "image-generation", phrase: "plan_can_cost_extra" },
    });
    await waitFor(() =>
      expect(state.toast.error).toHaveBeenCalledWith(
        "Making images on Claude bills differently now, so this wasn't switched on. Switch it on again to see how.",
      ),
    );
    expect(within(claudePanel).getByRole("switch", { name: /^Making images:/ })).toHaveAttribute("aria-checked", "false");

    // Next click asks with Plan, can cost extra and sends shown: "plan_can_cost_extra".
    fireEvent.click(within(claudePanel).getByRole("switch", { name: /^Making images:/ }));
    const nextDialog = await screen.findByRole("alertdialog");
    expect(nextDialog.textContent).toContain("Plan, can cost extra");
    fireEvent.click(within(nextDialog).getByRole("button", { name: "Allow" }));
    await waitFor(() => expect(pendingWrites).toHaveLength(3));
    expect(pendingWrites[2]).toMatchObject({
      profileId: "anthropic:max",
      kind: "image-generation",
      place: "routable",
      shown: "plan_can_cost_extra",
    });
    pendingWrites[2].finish({ ok: true });
    await waitFor(() =>
      expect(within(claudePanel).getByRole("switch", { name: /^Making images:/ })).toHaveAttribute("aria-checked", "true"),
    );
  });

  it("shows the runtime's newer Used for answer when reopening the account window after a use was allowed elsewhere", async () => {
    let allowedElsewhere = false;
    const { pendingWrites } = setupQueuedServer(
      {
        ...USED_FOR,
        "anthropic:max": {
          stepOpen: false,
          rows: [
            wire("pdf-reading", true, "in_your_plan"),
            wire("image-generation", false, "in_your_plan", { canBill: false }),
          ],
        },
      },
      [CLAUDE, CHATGPT, KEY],
      {
        onReadUsedFor: (pid, count, liveEntry) => {
          if (pid !== "anthropic:max") return undefined;
          if (allowedElsewhere) {
            return {
              ok: true,
              payload: {
                ok: true,
                profileId: pid,
                stepOpen: false,
                rows: liveEntry.rows.map((r) =>
                  r.kind === "image-generation"
                    ? wire("image-generation", true, "plan_can_cost_extra", { canBill: true })
                    : r,
                ),
              },
            };
          }
          if (count >= 3) {
            return {
              ok: true,
              payload: {
                ok: true,
                profileId: pid,
                stepOpen: false,
                rows: liveEntry.rows.map((r) =>
                  r.kind === "image-generation"
                    ? wire("image-generation", false, "plan_can_cost_extra", { canBill: true })
                    : r,
                ),
              },
            };
          }
          return undefined;
        },
      },
    );

    const firstView = render(<ProvidersSection />);
    await waitFor(() => expect(calls("providers.usedFor").length).toBeGreaterThanOrEqual(3));
    const claudePanel = await openAccount("anthropic:max");

    fireEvent.click(within(claudePanel).getByRole("switch", { name: /^Reading PDFs:/ }));
    await waitFor(() => expect(pendingWrites).toHaveLength(1));
    fireEvent.click(within(claudePanel).getByRole("switch", { name: /^Making images:/ }));

    // Close the account window while the first save is still in flight.
    fireEvent.click(document.querySelector("[data-test-modal-close]") as HTMLElement);
    await waitFor(() => expect(panel("anthropic:max")).toBeNull());

    // Finish write 1 -> pre-send check stops Making images because it can bill now.
    pendingWrites[0].finish({ ok: true });
    await waitFor(() =>
      expect(state.toast.error).toHaveBeenCalledWith(
        "Making images on Claude can add to a bill now, so this wasn't switched on. Switch it on again to allow it.",
      ),
    );

    // Later, Making images is allowed on another page or tab, and the person returns to Accounts.
    allowedElsewhere = true;
    const readsBeforeReturn = calls("providers.usedFor").length;
    firstView.unmount();
    render(<ProvidersSection />);
    await waitFor(() => expect(calls("providers.usedFor").length).toBeGreaterThanOrEqual(readsBeforeReturn + 3));
    const reopened = await openAccount("anthropic:max");
    expect(within(reopened).getByRole("switch", { name: /^Making images:/ })).toHaveAttribute("aria-checked", "true");
    expect(
      within(reopened.querySelector('[data-used-for-kind="image-generation"]') as HTMLElement).getByText(
        "Plan, can cost extra",
      ),
    ).toBeInTheDocument();
  });

  it("leaves out switched-off providers, disabled or paused routers, and accounts not used in Arc from the bill line while keeping active billing accounts", async () => {
    const offRouter = {
      id: "cliproxy:default",
      provider: "cliproxy",
      source: "profile",
      type: "api_key",
      routerType: "cliproxy",
      disabled: { until: null, setAt: 1_700_000_000_000 },
    };
    const syncedBehindOffRouter = {
      id: "anthropic:via:cliproxy:acct-1",
      provider: "anthropic",
      source: "profile",
      type: "api_key",
      via: { adapter: "cliproxy", connectionProfileId: "cliproxy:default", label: "CLIProxyAPI" },
    };
    const pausedInRouter = {
      id: "openai:via:cliproxy:acct-2",
      provider: "openai",
      source: "profile",
      type: "api_key",
      routerPaused: true,
    };
    const offProviderKey = {
      id: "openai:off",
      provider: "openai",
      source: "profile",
      type: "api_key",
      providerSwitchedOff: true,
    };
    const notInArcKey = {
      id: "xai:not-in-arc",
      provider: "xai",
      source: "profile",
      type: "api_key",
      uses: { arc: { allowed: false, default: "on" } },
    };
    const activeExpiredDisableKey = {
      id: "google:active",
      provider: "google",
      source: "profile",
      type: "api_key",
      disabled: { until: 1_700_000_000_000, setAt: 1_699_999_000_000 },
    };

    usedFor = {
      "cliproxy:default": { stepOpen: false, rows: [wire("chat", true, "pay_per_use")] },
      "anthropic:via:cliproxy:acct-1": { stepOpen: false, rows: [wire("chat", true, "pay_per_use")] },
      "openai:via:cliproxy:acct-2": { stepOpen: false, rows: [wire("chat", true, "pay_per_use", { harnessBills: true })] },
      "openai:off": { stepOpen: false, rows: [wire("chat", true, "pay_per_use")] },
      "xai:not-in-arc": { stepOpen: false, rows: [wire("chat", true, "pay_per_use")] },
      "google:active": { stepOpen: false, rows: [wire("chat", true, "pay_per_use")] },
    };

    answer([offRouter, syncedBehindOffRouter, pausedInRouter, offProviderKey, notInArcKey]);
    const first = render(<ProvidersSection />);
    await waitFor(() => expect(calls("providers.usedFor").length).toBeGreaterThanOrEqual(5));
    expect(document.querySelector('[data-bill-line="bills"]')).toBeNull();
    first.unmount();

    state.request.mockClear();
    answer([offRouter, syncedBehindOffRouter, pausedInRouter, offProviderKey, notInArcKey, activeExpiredDisableKey]);
    render(<ProvidersSection />);
    const line = await waitFor(() => {
      const el = document.querySelector('[data-bill-line="bills"]');
      expect(el).not.toBeNull();
      return el as HTMLElement;
    });
    expect(line).toHaveTextContent("1 use can add to a bill");
  });

  it("shows the free-trial sentence in every billing confirm box that switches Chat on, and hides it without trial or for other uses", async () => {
    const baseAnswer = (chatEndsTrial: boolean): UsedForAnswer => ({
      profileId: "openai:default",
      stepOpen: false,
      ...(chatEndsTrial ? { chatEndsTrial: true as const } : {}),
      rows: [
        { kind: "chat", place: "not_routable", routable: false, phrase: "pay_per_use", canBill: true },
        { kind: "image-generation", place: "not_routable", routable: false, phrase: "pay_per_use", canBill: true },
      ],
    });

    const withTrial = render(
      <UsedForSection
        answer={baseAnswer(true)}
        accountName="OpenAI API key"
        biller="OpenAI"
        nameOf={() => undefined}
        onSwitch={async () => {}}
      />,
    );
    fireEvent.click(screen.getByRole("switch", { name: /^Chat:/ }));
    const chatDialog = await screen.findByRole("alertdialog");
    expect(chatDialog.textContent).toContain("Switching Chat on ends your free Player One AI.");
    fireEvent.click(within(chatDialog).getByRole("button", { name: "Keep it for when I pick it" }));

    fireEvent.click(screen.getByRole("switch", { name: /^Making images:/ }));
    const imagesDialog = await screen.findByRole("alertdialog");
    expect(imagesDialog.textContent).not.toContain("Switching Chat on ends your free Player One AI.");
    withTrial.unmount();

    const withoutTrial = render(
      <UsedForSection
        answer={baseAnswer(false)}
        accountName="OpenAI API key"
        biller="OpenAI"
        nameOf={() => undefined}
        onSwitch={async () => {}}
      />,
    );
    fireEvent.click(screen.getByRole("switch", { name: /^Chat:/ }));
    const noTrialDialog = await screen.findByRole("alertdialog");
    expect(noTrialDialog.textContent).not.toContain("Switching Chat on ends your free Player One AI.");
    withoutTrial.unmount();

    const perUseView = render(
      <UsedForSection
        answer={{
          profileId: "cloud-ollama:plan",
          stepOpen: false,
          chatEndsTrial: true,
          rows: [
            {
              kind: "chat",
              place: "not_routable",
              routable: false,
              phrase: "in_your_plan",
              canBill: false,
              perUseAsk: { plan: "Pro" },
            },
          ],
        }}
        accountName="Ollama Cloud"
        biller="Ollama"
        nameOf={() => undefined}
        onSwitch={async () => {}}
      />,
    );
    fireEvent.click(screen.getByRole("switch", { name: /^Chat:/ }));
    const perUseDialog = await screen.findByRole("alertdialog");
    expect(perUseDialog.textContent).toContain("Switching Chat on ends your free Player One AI.");
    perUseView.unmount();

    const paidExtraView = render(
      <UsedForSection
        answer={{
          profileId: "anthropic:extra",
          stepOpen: false,
          chatEndsTrial: true,
          rows: [
            {
              kind: "chat",
              place: "not_routable",
              routable: false,
              phrase: "plan_can_cost_extra",
              canBill: true,
              why: "needs_ok",
            },
          ],
        }}
        accountName="Claude Max"
        biller="Anthropic"
        nameOf={() => undefined}
        onSwitch={async () => {}}
      />,
    );
    fireEvent.click(document.querySelector('[data-paid-extra-allow="anthropic:extra"]') as HTMLElement);
    const paidExtraDialog = await screen.findByRole("alertdialog");
    expect(paidExtraDialog.textContent).toContain("Switching Chat on ends your free Player One AI.");
    paidExtraView.unmount();
  });
});
