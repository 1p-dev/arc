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
vi.mock("@/components/setup/ProviderHelpVideo", () => ({ ProviderHelpVideo: () => null }));
vi.mock("@/components/ProviderLogo", () => ({ ProviderLogo: () => null }));
vi.mock("@/components/ProviderDetailModal", () => ({ ProviderDetailModal: () => null }));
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
 * Every Used for panel starts collapsed. Most of these tests are about what is inside one, so by default the page
 * is rendered and each panel opened by hand, the way a person would; `open: false` leaves them as they start.
 */
async function renderPage(rows: Row[] = [CLAUDE, CHATGPT, KEY], { open = true }: { open?: boolean } = {}) {
  answer(rows);
  render(<ProvidersSection />);
  await waitFor(() => expect(document.querySelectorAll("[data-used-for]").length).toBe(rows.length));
  if (open) {
    for (const button of document.querySelectorAll<HTMLElement>('[data-used-for] button[aria-expanded="false"]')) fireEvent.click(button);
  }
}

const panel = (profileId: string) => document.querySelector(`[data-used-for="${profileId}"]`) as HTMLElement;
const kindsIn = (profileId: string) =>
  [...panel(profileId).querySelectorAll("[data-used-for-kind]")].map((row) => row.getAttribute("data-used-for-kind"));

beforeEach(() => {
  usedFor = USED_FOR;
  purposes = {};
  state.request.mockReset();
  state.toast.success.mockReset();
  state.toast.error.mockReset();
  state.routing.setTable.mockClear();
});

describe("the Used for panel", () => {
  it("starts every panel collapsed, even one with uses that can bill and kinds switched off", async () => {
    await renderPage(undefined, { open: false });
    for (const id of ["anthropic:max", "openai-codex:plus", "openai:default"]) {
      expect(within(panel(id)).getByRole("button", { expanded: false })).toBeInTheDocument();
      expect(panel(id).querySelector("[data-used-for-kind]")).toBeNull();
    }
    // The chevron is inline, after the summary text, in the same button.
    const summary = within(panel("openai:default")).getByRole("button", { expanded: false });
    // It is kept with the summary's last word (one no-wrap span), so a wrapped line never leaves it alone.
    const tail = summary.lastElementChild as HTMLElement;
    expect(tail.textContent?.trim().length).toBeGreaterThan(0);
    expect(tail.lastElementChild?.tagName.toLowerCase()).toBe("svg");
  });

  it("still opens the panel a ?account= link names, and only that one", async () => {
    window.history.replaceState({}, "", "/admin/accounts?account=openai:default");
    try {
      await renderPage(undefined, { open: false });
      await waitFor(() => expect(kindsIn("openai:default").length).toBe(5));
      expect(panel("anthropic:max").querySelector("[data-used-for-kind]")).toBeNull();
      expect(panel("openai-codex:plus").querySelector("[data-used-for-kind]")).toBeNull();
    } finally {
      window.history.replaceState({}, "", "/");
    }
  });

  it("draws the runtime's rows for each account, in its order, and no kind the runtime did not send", async () => {
    await renderPage();
    expect(kindsIn("openai:default")).toEqual(["chat", "image-generation", "transcription", "spoken-replies", "embedding"]);
    const key = within(panel("openai:default"));
    expect(key.getByRole("switch", { name: /^Spoken replies:/ })).toHaveAttribute("aria-checked", "true");
    expect(key.getByRole("switch", { name: /^Chat:/ })).toHaveAttribute("aria-checked", "false");
    expect(key.getAllByText("Pay per use")).toHaveLength(5);
    expect(panel("openai:default").textContent).toContain("2 on, 3 off, 2 can bill");
  });

  it("is one line on an account with nothing that can bill and nothing off, and opens on request", async () => {
    await renderPage(undefined, { open: false });
    const claude = panel("anthropic:max");
    expect(claude.textContent).toContain("Used for Chat, Describing images and Reading PDFs. All in your plan.");
    expect(claude.querySelector("[data-used-for-kind]")).toBeNull();
    fireEvent.click(within(claude).getByRole("button", { expanded: false }));
    expect(kindsIn("anthropic:max")).toEqual(["chat", "image-description", "pdf-reading"]);
  });

  it("asks once before a use that can bill is switched on, and writes only on the yes", async () => {
    await renderPage();
    fireEvent.click(within(panel("openai:default")).getByRole("switch", { name: /^Chat:/ }));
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
    fireEvent.click(within(panel("openai:default")).getByRole("switch", { name: /^Making images:/ }));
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
    fireEvent.click(within(panel("anthropic:max")).getByRole("switch", { name: /^Reading PDFs:/ }));
    fireEvent.click(within(panel("openai:default")).getByRole("switch", { name: /^Memory search:/ }));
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
    const base = state.request.getMockImplementation();
    state.request.mockImplementation(async (method: string, params: Record<string, unknown> = {}) =>
      method === "providers.setAccountPlace" ? { ok: false, error: { message: "refused" } } : base?.(method, params),
    );
    const spoken = () => within(panel("openai:default")).getByRole("switch", { name: /^Spoken replies:/ });
    fireEvent.click(spoken());
    await waitFor(() => expect(state.toast.error).toHaveBeenCalledWith(expect.stringContaining("refused")));
    await waitFor(() => expect(spoken()).toHaveAttribute("aria-checked", "true"));
  });

  it("says how many models allowed one by one went with the provider's last account", async () => {
    await renderPage();
    const base = state.request.getMockImplementation();
    state.request.mockImplementation(async (method: string, params: Record<string, unknown> = {}) =>
      method === "providers.setAccountPlace"
        ? { ok: true, payload: { ok: true, clearedAllowed: ["openai/tts-1", "openai/gpt-4o-mini-tts"] } }
        : base?.(method, params),
    );
    fireEvent.click(within(panel("openai:default")).getByRole("switch", { name: /^Spoken replies:/ }));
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
    const note = (kind: string) =>
      panel("openai:default").querySelector(`[data-used-for-kind="${kind}"] [data-used-for-note]`)?.textContent;
    expect(note("chat")).toBe("Off: Claude and ChatGPT cover Chat.");
    expect(note("image-generation")).toBe("Off: ChatGPT covers Making images.");
    expect(note("transcription")).toBe("Off: only when you pick it.");
    expect(note("spoken-replies")).toBe("First choice.");
    expect(note("judgement")).toBe("Second choice.");
    expect(note("embedding")).toBe("New memory indexes are built on it.");
  });
});

describe("switching memory search off where an index is built", () => {
  const INDEX = { agentId: "main", built: { provider: "openai", model: "text-embedding-3-small" }, wants: { provider: "gemini", model: "gemini-embedding-001" } };

  function holdMemorySearch() {
    const base = state.request.getMockImplementation();
    state.request.mockImplementation(async (method: string, params: Record<string, unknown> = {}) =>
      method === "providers.setAccountPlace" && params.kind === "embedding" && params.confirmRebuild !== true
        ? {
            ok: false,
            error: {
              message: "A memory index is built on this provider.",
              details: { reason: "embedding_rebuild_needs_confirmation", indexes: [INDEX] },
            },
          }
        : base?.(method, params),
    );
  }

  it("asks first, naming the index and what it would be rebuilt on, and writes nothing more on Keep it on", async () => {
    await renderPage();
    holdMemorySearch();
    fireEvent.click(within(panel("openai:default")).getByRole("switch", { name: /^Memory search:/ }));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toHaveTextContent(
      "The search index of main, built on openai/text-embedding-3-small, is rebuilt on gemini/gemini-embedding-001",
    );
    fireEvent.click(within(dialog).getByRole("button", { name: "Keep it on" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(calls("providers.setAccountPlace")).toEqual([{ profileId: "openai:default", kind: "embedding", place: "not_routable" }]);
    expect(state.toast.error).not.toHaveBeenCalled();
  });

  it("sends the switch again with the rebuild confirmed on a yes", async () => {
    await renderPage();
    holdMemorySearch();
    fireEvent.click(within(panel("openai:default")).getByRole("switch", { name: /^Memory search:/ }));
    fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Switch off and rebuild" }));
    await waitFor(() =>
      expect(calls("providers.setAccountPlace")).toEqual([
        { profileId: "openai:default", kind: "embedding", place: "not_routable" },
        {
          profileId: "openai:default",
          kind: "embedding",
          place: "not_routable",
          confirmRebuild: true,
          // The yes is for exactly what was shown: each index and the model it is rebuilt on.
          confirmedIndexes: [{ agentId: "main", to: { provider: "gemini", model: "gemini-embedding-001" } }],
        },
      ]),
    );
  });
});

describe("the top line", () => {
  const toggle = () => document.querySelector('[data-bill-line="bills"] [data-bill-line-toggle]') as HTMLElement;

  beforeEach(() => {
    window.localStorage.removeItem(BILL_LINE_OPEN_KEY);
  });

  it("starts collapsed, as one line with the count", async () => {
    await renderPage();
    const line = document.querySelector('[data-bill-line="bills"]') as HTMLElement;
    expect(line.textContent).toContain("2 uses can add to a bill");
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
    expect(line.textContent).not.toContain("Spoken replies and Memory search, on OpenAI.");
    expect(within(line).queryByRole("button", { name: "Show OpenAI" })).toBeNull();
  });

  it("opens on a click to name each use that can add to a bill with its account, and Show opens that account", async () => {
    await renderPage(undefined, { open: false });
    fireEvent.click(toggle());
    const line = document.querySelector('[data-bill-line="bills"]') as HTMLElement;
    expect(toggle().getAttribute("aria-expanded")).toBe("true");
    expect(line.textContent).toContain("Spoken replies and Memory search, on OpenAI.");
    // The key's panel is collapsed until Show opens it.
    expect(kindsIn("openai:default")).toEqual([]);
    fireEvent.click(within(line).getByRole("button", { name: "Show OpenAI" }));
    await waitFor(() => expect(kindsIn("openai:default").length).toBe(5));
  });

  it("remembers whether it was left open, in this browser", async () => {
    await renderPage();
    fireEvent.click(toggle());
    expect(window.localStorage.getItem(BILL_LINE_OPEN_KEY)).toBe("1");
    cleanup();
    await renderPage();
    expect(toggle().getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(toggle());
    expect(window.localStorage.getItem(BILL_LINE_OPEN_KEY)).toBe("0");
    cleanup();
    await renderPage();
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
    first.unmount();

    // A legacy key the runtime gives no answer for is no evidence that nothing bills.
    const env = { id: "groq:env", provider: "groq", source: "env", type: "api_key", preview: "gsk_" };
    answer([CLAUDE, env]);
    render(<ProvidersSection />);
    await waitFor(() => expect(panel("anthropic:max")).not.toBeNull());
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
    // Spoken replies still has the free voice used automatically: not named.
    expect(document.querySelector("[data-quiet-kinds]")?.textContent).not.toContain("Spoken replies");
  });
});

describe("an account whose last step was closed early", () => {
  it("offers the step again, and closing it once more writes nothing", async () => {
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
    fireEvent.click(screen.getByRole("button", { name: "Choose what it is used for" }));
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
