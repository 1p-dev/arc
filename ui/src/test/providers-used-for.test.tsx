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
    }) => (
      <div data-test-modal={props.profileId} data-focus-section={props.focusSection ?? ""}>
        {props.actions ? <AccountActionBar actions={props.actions} /> : null}
        {props.usedFor ? <UsedForSection {...props.usedFor} /> : null}
      </div>
    ),
  };
});
vi.mock("@/components/ModelPickerModal", () => ({ isModelFresh: () => true, modelVersion: () => 1 }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));

import { ProvidersSection } from "@/components/settings/ProvidersSection";
import { BILL_LINE_OPEN_KEY } from "@/components/settings/used-for/ProvidersBillLine";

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
  ...extra,
});

const USED_FOR: Record<string, { stepOpen: boolean; rows: Row[] }> = {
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
      expect(calls("providers.setAccountPlace")).toEqual([{ profileId: "openai:default", kind: "chat", place: "routable" }]),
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
        { profileId: "anthropic:max", kind: "pdf-reading", place: "routable" },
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

  it("says nothing can add to a bill only when every account answered", async () => {
    usedFor = { "anthropic:max": USED_FOR["anthropic:max"], "openai-codex:plus": USED_FOR["openai-codex:plus"] };
    answer([CLAUDE, CHATGPT]);
    const first = render(<ProvidersSection />);
    await waitFor(() => expect(document.querySelector('[data-bill-line="none"]')).not.toBeNull());
    expect(document.querySelector('[data-bill-line="none"]')?.textContent).toContain(
      "Nothing Arc uses by itself can add to a bill.",
    );
    first.unmount();

    // A legacy key the runtime gives no answer for is no evidence that nothing bills.
    const env = { id: "groq:env", provider: "groq", source: "env", type: "api_key", preview: "gsk_" };
    await renderPage([CLAUDE, env]);
    expect(document.querySelector("[data-bill-line]")).toBeNull();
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
    await waitFor(() => expect(document.querySelector("[data-quiet-kinds]")?.textContent).toContain("Memory search"));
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
