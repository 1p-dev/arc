/** @vitest-environment jsdom */

/**
 * New-chat "Run on" harness selector inside the model-and-effort picker.
 * Covers:
 * - Auto sends no `runOn` field and leaves the composer chip unchanged.
 * - Picking an eligible harness sends `sessionOverrides.runOn` on start and folds the harness name into the chip.
 * - Refused harnesses are dimmed, cannot be picked, and show the runtime's refusal sentence once under the group.
 * - Only Arc, Claude Code, Codex, and Antigravity (only when eligible) render; Kimi, OpenCode, and Copilot are omitted.
 * - A failed read or a missing `pool` shows an error / the read's own reason and never renders a default list.
 * - On a narrow phone trigger, effort and model yield before the picked harness name so it stays whole.
 * - Started chats hide Run on and never call `routing.eligibleHarnesses`; `sessions.patch` strips `runOn`.
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelChoice, ModelEffortSpec } from "@/monitors/hooks";
import { fixtureModel } from "@/test/helpers/models";

const state = vi.hoisted(() => {
  const listeners = new Map<string, Set<(payload: unknown) => void>>();
  const gateway = {
    status: "connected" as "connected" | "disconnected",
    error: null as string | null,
    request: vi.fn(),
    on: (event: string, handler: (payload: unknown) => void) => {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event)!.add(handler);
      return () => listeners.get(event)?.delete(handler);
    },
    onStatus: () => () => {},
  };
  return {
    gateway,
    models: [] as ModelChoice[],
    /** The pool the picker last listed models by. */
    listPool: null as string | null,
    listError: null as string | null,
    providers: [] as unknown[],
    mobile: false,
    purposes: null as unknown,
    project: null as null | {
      enabled: boolean;
      allProjects: boolean;
      scopeProjectId: string | undefined;
    },
    toast: { success: vi.fn(), error: vi.fn() },
  };
});

vi.mock("sonner", () => ({ toast: state.toast }));
vi.mock("@/contexts/ProjectContext", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/contexts/ProjectContext")>()),
  useProjectOptional: () => state.project,
}));
vi.mock("@/gateway/store", async () => {
  const { createContext } = await import("react");
  return { GatewayContext: createContext(state.gateway) };
});
vi.mock("@/gateway/hooks", () => ({
  useGateway: () => state.gateway,
  useGatewayStatus: () => ({ status: state.gateway.status, error: state.gateway.error }),
}));
vi.mock("@/gateway/modelPurposesApi", () => ({
  useModelPurposes: () => ({ purposes: state.purposes }),
}));
const routingApi = vi.hoisted(() => ({ getTable: async () => ({}) }));
vi.mock("@/gateway/routing", () => ({ useRoutingApi: () => routingApi }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => state.mobile }));
vi.mock("@/components/ModelInfoModal", () => ({
  ModelInfoModal: ({ model }: { model: ModelChoice }) => (
    <div data-testid="model-info">{model.name}</div>
  ),
}));
vi.mock("@/monitors/hooks", () => ({
  useAgentList: () => [],
  useConnectedModels: (opts?: { poolId?: string | null }) => {
    state.listPool = opts?.poolId ?? null;
    return {
      models: state.models,
      allModels: state.models,
      providers: state.providers,
      loading: false,
      error: state.listError,
    };
  },
  useSingleModelLookup: (provider: string | null, id: string | null) => {
    if (!provider || !id) return { model: null, settled: true };
    return {
      model: state.models.find((m) => m.provider === provider && m.id === id) ?? null,
      settled: true,
    };
  },
  splitModelRef: (ref: string | null | undefined) => {
    if (!ref) return [null, null];
    const i = ref.indexOf("/");
    return i < 0 ? [null, ref] : [ref.slice(0, i), ref.slice(i + 1)];
  },
}));

import {
  ChatModelProvider,
  useChatModel,
  useChatModelChatStartedRef,
  useChatModelSessionKeyRef,
} from "@/contexts/ChatModelContext";
import { ModelEffortPicker } from "@/components/chat/model-picker/ModelEffortPicker";
import { HarnessPoolChip } from "@/components/pools/HarnessPoolChip";
import { type AgentHarness, rememberHarnessAgents } from "@/lib/harness-agents";
import type { HarnessChatModels } from "@/lib/harness-chat-models";
import { formatAvailabilityUntil } from "@/lib/modelAvailability";
import { markModelCatalogChanged } from "@/gateway/modelCatalogRevision";

const SPEC: ModelEffortSpec = {
  levels: ["low", "medium", "high"],
  native: "high",
  default: "high",
};

let SOL: ModelChoice;
let latest: {
  chat: ReturnType<typeof useChatModel>;
  started: { current: boolean };
  key: { current: string | null };
};

function Probe() {
  latest = {
    chat: useChatModel(),
    started: useChatModelChatStartedRef(),
    key: useChatModelSessionKeyRef(),
  };
  return null;
}

function renderNewChatPicker(agentId = "main", harness?: HarnessChatModels) {
  return render(
    <MemoryRouter>
      <ChatModelProvider agentId={agentId}>
        <Probe />
        <div data-composer-model-controls>
          <ModelEffortPicker harness={harness} />
        </div>
      </ChatModelProvider>
    </MemoryRouter>,
  );
}

const DEFAULT_ROUTE = {
  route: {
    poolId: "default",
    primary: { provider: "openai", model: "gpt-6-sol" },
    fallbacks: [],
    source: "default",
  },
  effort: [{ model: "openai/gpt-6-sol", level: "high", source: "default" }],
  activePool: { id: "default", name: "Default Pool", source: "default", exists: true },
  sessionPool: null,
  projectPoolPolicy: null,
};

function setGatewayResponder(
  eligibleHandler: (
    params?: Record<string, unknown>,
  ) => Promise<{ ok: boolean; payload?: unknown; error?: unknown }>,
) {
  state.gateway.request.mockImplementation(
    async (method: string, params?: Record<string, unknown>) => {
      if (method === "routing.test") return { ok: true, payload: DEFAULT_ROUTE };
      if (method === "routing.eligibleHarnesses") return await eligibleHandler(params);
      if (method === "sessions.patch") return { ok: true, payload: { entry: {} } };
      return { ok: true, payload: {} };
    },
  );
}

async function openPicker() {
  const trigger = await waitFor(() => {
    const el = document.querySelector<HTMLButtonElement>("[data-composer-model-trigger]");
    expect(el).not.toBeNull();
    expect(el!.className).not.toContain("invisible");
    return el!;
  });
  await act(async () => {
    fireEvent.click(trigger);
  });
  return await screen.findByRole("dialog", { name: "Choose a model" });
}

beforeEach(() => {
  vi.clearAllMocks();
  SOL = {
    ...fixtureModel("api-flagship"),
    id: "gpt-6-sol",
    provider: "openai",
    name: "GPT-6 Sol",
    connected: true,
    effort: SPEC,
  } as ModelChoice;
  state.models = [SOL];
  state.providers = [];
  state.listError = null;
  state.mobile = false;
  state.purposes = null;
  state.project = null;
  state.gateway.status = "connected";
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("New-chat Run on picker inside ModelEffortPicker", () => {
  it("Auto sends no runOn field and keeps the closed composer chip unchanged", async () => {
    setGatewayResponder(async () => ({
      ok: true,
      payload: {
        pool: { id: "default", name: "Default Pool" },
        harnesses: [
          { harness: "arc", eligible: true },
          { harness: "claude", eligible: true },
          { harness: "codex", eligible: true },
          {
            harness: "antigravity",
            eligible: false,
            code: "pool_sign_in_not_listed",
            reason: 'Account pool "Default Pool" does not include an Antigravity sign-in.',
          },
        ],
      },
    }));

    renderNewChatPicker();
    await waitFor(() => {
      const trigger = document.querySelector("[data-composer-model-trigger]");
      expect(trigger?.textContent).toContain("GPT-6 Sol");
    });

    // No separate Run on button in the composer, and no harness label on Auto.
    expect(document.querySelector("[data-composer-run-on-label]")).toBeNull();
    expect(document.querySelector("[data-run-on-toggle]")).toBeNull();

    const drained = latest.chat.consumePendingSessionSettings();
    expect(drained.runOn).toBeUndefined();
    expect("runOn" in drained).toBe(false);
  });

  it("picking a harness folds it into the model chip, sends sessionOverrides.runOn, and switching back to Auto omits it", async () => {
    setGatewayResponder(async () => ({
      ok: true,
      payload: {
        pool: { id: "pool-claude", name: "Claude Code Pool" },
        harnesses: [
          { harness: "arc", eligible: true },
          { harness: "claude", eligible: true },
          { harness: "codex", eligible: true },
          { harness: "kimi", eligible: true },
          { harness: "opencode", eligible: true },
          { harness: "copilot", eligible: true },
          { harness: "antigravity", eligible: true },
        ],
      },
    }));

    renderNewChatPicker("assistant");
    const dialog = await openPicker();

    // Expand Run on inside the model picker.
    const toggle = await waitFor(() => {
      const btn = dialog.querySelector<HTMLButtonElement>("[data-run-on-toggle]");
      expect(btn).not.toBeNull();
      return btn!;
    });
    await act(async () => {
      fireEvent.click(toggle);
    });

    // Wait for eligible rows; Kimi, OpenCode and Copilot must be omitted.
    await waitFor(() => {
      expect(dialog.querySelector('[data-run-on-option="claude"]')).not.toBeNull();
    });
    const renderedOrder = Array.from(
      dialog.querySelectorAll<HTMLElement>("[data-run-on-option]"),
    ).map((el) => el.dataset.runOnOption);
    // Approved mockup order: Auto, Arc, Antigravity (when eligible), Claude Code, Codex.
    expect(renderedOrder).toEqual(["auto", "arc", "antigravity", "claude", "codex"]);
    expect(dialog.querySelector('[data-run-on-option="kimi"]')).toBeNull();
    expect(dialog.querySelector('[data-run-on-option="opencode"]')).toBeNull();
    expect(dialog.querySelector('[data-run-on-option="copilot"]')).toBeNull();

    // Pick Claude Code and check both the quiet external note and host warning.
    await act(async () => {
      fireEvent.click(dialog.querySelector<HTMLButtonElement>('[data-run-on-option="claude"]')!);
    });
    expect(dialog.querySelector("[data-run-on-external-note]")?.textContent).toBe(
      "Keeps its memory and instructions. Arc's skills don't load there.",
    );
    expect(dialog.querySelector("[data-run-on-host-warning]")?.textContent).toContain(
      "On this computer it can reach files outside its folder, with this agent's full access.",
    );

    // Apply via the sticky Use bar.
    const useBtn = dialog.querySelector<HTMLButtonElement>("[data-model-use]")!;
    expect(useBtn.disabled).toBe(false);
    await act(async () => {
      fireEvent.click(useBtn);
    });

    // Closed composer chip shows the picked harness inside the model chip.
    expect(document.querySelector("[data-composer-run-on-label]")?.textContent).toBe("Claude Code");

    // Draining pending session overrides carries `runOn: "claude"`.
    const drained = latest.chat.consumePendingSessionSettings();
    expect(drained.runOn).toBe("claude");

    // Picking Auto again clears `runOn`.
    await act(async () => {
      latest.chat.selectRunOn("claude");
      latest.chat.selectRunOn(null);
    });
    expect(document.querySelector("[data-composer-run-on-label]")).toBeNull();
    expect(latest.chat.consumePendingSessionSettings().runOn).toBeUndefined();
  });

  it("shows Antigravity dimmed, with how to approve it, when only its computer's approval is missing", async () => {
    const reason =
      "This agent isn't approved to run on studio-pc yet. In one of your chats, ask another agent to start it on Antigravity CLI, then approve the access card.";
    setGatewayResponder(async () => ({
      ok: true,
      payload: {
        pool: { id: "default", name: "Default Pool" },
        harnesses: [
          { harness: "arc", eligible: true },
          {
            harness: "antigravity",
            eligible: false,
            code: "ordinary_agent_computer_not_approved",
            reason,
          },
        ],
      },
    }));

    renderNewChatPicker("assistant");
    const dialog = await openPicker();
    const toggle = await waitFor(() => {
      const btn = dialog.querySelector<HTMLButtonElement>("[data-run-on-toggle]");
      expect(btn).not.toBeNull();
      return btn!;
    });
    await act(async () => {
      fireEvent.click(toggle);
    });

    const row = await waitFor(() => {
      const btn = dialog.querySelector<HTMLButtonElement>('[data-run-on-option="antigravity"]');
      expect(btn).not.toBeNull();
      return btn!;
    });
    expect(row.disabled).toBe(true);
    expect(dialog.querySelector("[data-run-on-refusal-note]")?.textContent).toBe(reason);
  });

  it("shows a time in a refused harness's reason as the reader's own", async () => {
    const until = new Date();
    until.setHours(23, 59, 0, 0);
    const reason = `No usable sign-in: at its limit until ${until.toISOString()}.`;
    setGatewayResponder(async () => ({
      ok: true,
      payload: {
        pool: { id: "default", name: "Default Pool" },
        harnesses: [
          { harness: "arc", eligible: true },
          { harness: "claude", eligible: false, code: "pool_no_usable_account", reason },
        ],
      },
    }));

    renderNewChatPicker("assistant");
    const dialog = await openPicker();
    const toggle = await waitFor(() => {
      const btn = dialog.querySelector<HTMLButtonElement>("[data-run-on-toggle]");
      expect(btn).not.toBeNull();
      return btn!;
    });
    await act(async () => {
      fireEvent.click(toggle);
    });
    await waitFor(() => {
      expect(dialog.querySelector("[data-run-on-refusal-note]")?.textContent).toBe(
        reason.replace(until.toISOString(), formatAvailabilityUntil(until.getTime())),
      );
    });
  });

  it("refused harnesses are dimmed, cannot be picked, and show the runtime sentence once; ineligible Antigravity is omitted", async () => {
    const refusalSentence =
      "assistant is a sandboxed agent and cannot run on external harnesses. Nothing was started.";
    setGatewayResponder(async () => ({
      ok: true,
      payload: {
        pool: { id: "default", name: "Default Pool" },
        harnesses: [
          { harness: "arc", eligible: true },
          {
            harness: "claude",
            eligible: false,
            code: "ordinary_agent_sandboxed",
            reason: refusalSentence,
          },
          {
            harness: "codex",
            eligible: false,
            code: "ordinary_agent_sandboxed",
            reason: refusalSentence,
          },
          {
            harness: "antigravity",
            eligible: false,
            code: "ordinary_agent_sandboxed",
            reason: refusalSentence,
          },
        ],
      },
    }));

    renderNewChatPicker("assistant");
    const dialog = await openPicker();
    const toggle = await waitFor(() => {
      const btn = dialog.querySelector<HTMLButtonElement>("[data-run-on-toggle]");
      expect(btn).not.toBeNull();
      return btn!;
    });
    await act(async () => {
      fireEvent.click(toggle);
    });

    await waitFor(() => {
      expect(dialog.querySelector('[data-run-on-option="claude"]')).not.toBeNull();
    });

    // Antigravity is omitted when ineligible.
    expect(dialog.querySelector('[data-run-on-option="antigravity"]')).toBeNull();

    // Claude Code and Codex are dimmed and disabled.
    const claudeBtn = dialog.querySelector<HTMLButtonElement>('[data-run-on-option="claude"]')!;
    const codexBtn = dialog.querySelector<HTMLButtonElement>('[data-run-on-option="codex"]')!;
    expect(claudeBtn.disabled).toBe(true);
    expect(claudeBtn.getAttribute("aria-disabled")).toBe("true");
    expect(codexBtn.disabled).toBe(true);

    // Runtime refusal sentence renders once under the dimmed group.
    const refusalNotes = dialog.querySelectorAll("[data-run-on-refusal-note]");
    expect(refusalNotes).toHaveLength(1);
    expect(refusalNotes[0].textContent).toBe(refusalSentence);

    // Clicking a refused harness cannot pick it.
    await act(async () => {
      fireEvent.click(claudeBtn);
    });
    expect(dialog.querySelector('[data-run-on-option="auto"]')?.getAttribute("aria-checked")).toBe(
      "true",
    );
    expect(dialog.querySelector<HTMLButtonElement>("[data-model-use]")!.disabled).toBe(true);
  });

  it.each([
    ["the app the agent's first model is set to", { usualPlace: "claude", pickedPlace: "claude" }, "usual place (Claude Code)"],
    ["Arc when the runtime says so", { usualPlace: "arc", pickedPlace: "arc" }, "usual place (Arc)"],
    ["no place when the runtime can't say", {}, null],
  ])("names %s as the usual place", async (_name, places, words) => {
    setGatewayResponder(async () => ({
      ok: true,
      payload: {
        pool: { id: "default", name: "Default Pool" },
        ...places,
        harnesses: [
          { harness: "arc", eligible: true },
          { harness: "claude", eligible: true },
        ],
      },
    }));
    renderNewChatPicker("assistant");
    const dialog = await openPicker();
    const section = () => dialog.querySelector("[data-run-on-section]")?.textContent ?? "";
    await waitFor(() => expect(section()).toContain(words ?? "This agent's usual place"));
    if (!words) expect(section()).not.toContain("usual place (");
  });

  it("shows an error and never a default list when routing.eligibleHarnesses fails", async () => {
    setGatewayResponder(async () => ({
      ok: false,
      error: { code: "UNAVAILABLE", message: "Gateway unavailable for harness check." },
    }));

    renderNewChatPicker("assistant");
    const dialog = await openPicker();

    await waitFor(() => {
      expect(dialog.querySelector("[data-run-on-error]")).not.toBeNull();
    });
    expect(dialog.querySelector("[data-run-on-error]")?.textContent).toContain(
      "Gateway unavailable for harness check.",
    );
    // Never falls back to a default list of harnesses.
    expect(dialog.querySelectorAll("[data-run-on-option]")).toHaveLength(0);
  });

  it("shows the read's own reason and never invents a pool name or default list when pool is missing", async () => {
    setGatewayResponder(async () => ({
      ok: true,
      payload: {
        harnesses: [
          {
            harness: "arc",
            eligible: false,
            code: "pool_unreadable",
            reason: "Could not read the account pool for this session. Nothing was started.",
          },
          {
            harness: "claude",
            eligible: false,
            code: "pool_unreadable",
            reason: "Could not read the account pool for this session. Nothing was started.",
          },
        ],
      },
    }));

    renderNewChatPicker("assistant");
    const dialog = await openPicker();

    await waitFor(() => {
      expect(dialog.querySelector("[data-run-on-error]")).not.toBeNull();
    });
    const section = dialog.querySelector("[data-run-on-section]")!;
    expect(section.textContent).toContain(
      "Could not read the account pool for this session. Nothing was started.",
    );
    expect(section.textContent).not.toContain("Default Pool");
    expect(dialog.querySelectorAll("[data-run-on-option]")).toHaveLength(0);
  });

  it("keeps the picked harness name whole on a narrow phone chip by dropping effort and model first", async () => {
    setGatewayResponder(async () => ({
      ok: true,
      payload: {
        pool: { id: "default", name: "Default Pool" },
        harnesses: [
          { harness: "arc", eligible: true },
          { harness: "claude", eligible: true },
          { harness: "codex", eligible: true },
        ],
      },
    }));

    state.mobile = true;
    renderNewChatPicker("assistant");
    await waitFor(() => {
      expect(document.querySelector("[data-composer-model-trigger]")).not.toBeNull();
    });

    await act(async () => {
      latest.chat.selectRunOn("claude");
    });

    const textContainer = document.querySelector<HTMLElement>("[data-composer-model-text]")!;
    const lead = textContainer.querySelector<HTMLElement>("[data-composer-model-lead]")!;
    const effortPart = textContainer.querySelector<HTMLElement>(
      '[data-composer-model-part="effort"]',
    )!;
    const runOnPart = textContainer.querySelector<HTMLElement>("[data-composer-run-on-part]")!;
    const runOnLabel = textContainer.querySelector<HTMLElement>("[data-composer-run-on-label]")!;

    expect(runOnLabel.textContent).toBe("Claude Code");
    // Harness label must never be inside a truncating container: it stays shrink-0 whitespace-nowrap.
    expect(runOnPart.className).toContain("shrink-0");
    expect(runOnPart.className).toContain("whitespace-nowrap");

    // Simulate tight phone width where model + effort + harness overflows, and even model + harness overflows.
    Object.defineProperty(textContainer, "clientWidth", { configurable: true, value: 110 });
    Object.defineProperty(textContainer, "scrollWidth", {
      configurable: true,
      get() {
        const modelHidden = lead.dataset.partClipped === "true";
        const effortHidden = effortPart.dataset.partClipped === "true";
        if (modelHidden) return 85; // "Claude Code" alone fits
        if (effortHidden) return 155; // "GPT-6 Sol · Claude Code" still overflows 110px
        return 200; // "GPT-6 Sol · High · Claude Code" overflows
      },
    });
    Object.defineProperty(lead, "clientWidth", { configurable: true, value: 25 });
    Object.defineProperty(lead, "scrollWidth", {
      configurable: true,
      get: () => (effortPart.dataset.partClipped === "true" ? 70 : 115),
    });

    // Re-trigger layout effect by toggling runOn to codex and back to claude.
    await act(async () => {
      latest.chat.selectRunOn("codex");
    });
    await act(async () => {
      latest.chat.selectRunOn("claude");
    });

    // Effort and model lead are clipped visually (sr-only), while "Claude Code" stays visible and whole.
    expect(effortPart.dataset.partClipped).toBe("true");
    expect(lead.dataset.partClipped).toBe("true");
    expect(runOnPart.dataset.partClipped).toBeUndefined();
    expect(runOnPart.dataset.leadClipped).toBe("true");
    expect(within(runOnPart).getByText("Claude Code")).toBeTruthy();
  });

  it("renders pool-scoped Antigravity sign-in only (never another pool's sign-in), uses 6px icon radii, Notice host warning, and keeps notes outside radiogroup", async () => {
    state.gateway.request.mockImplementation(async (method: string) => {
      if (method === "routing.test") return { ok: true, payload: DEFAULT_ROUTE };
      if (method === "routing.eligibleHarnesses") {
        return {
          ok: true,
          payload: {
            pool: { id: "pool-claude", name: "Claude Code Pool" },
            harnesses: [
              { harness: "arc", eligible: true },
              { harness: "claude", eligible: true },
              { harness: "codex", eligible: true },
              { harness: "antigravity", eligible: true },
            ],
          },
        };
      }
      if (method === "pools.list") {
        return {
          ok: true,
          payload: {
            pools: [
              {
                id: "default",
                name: "Default Pool",
                isDefault: true,
                accountOrder: [],
                strategy: { kind: "inherit" },
                accountCount: 0,
                harnessSignInRefs: ["google-antigravity:other-node:d2-1p"],
              },
              {
                id: "pool-claude",
                name: "Claude Code Pool",
                isDefault: false,
                accountOrder: [],
                strategy: { kind: "inherit" },
                accountCount: 0,
                harnessSignInRefs: ["google-antigravity:node-studio-pc:d1-1p"],
              },
            ],
            defaultPoolId: "default",
            agentPools: {},
            unpooledProfileIds: [],
          },
        };
      }
      if (method === "harnesses.signIns.list") {
        return {
          ok: true,
          payload: {
            now: Date.now(),
            harness: "antigravity",
            signIns: [
              {
                id: "signin-d2-1p",
                storeId: "home:d2-1p",
                harness: "antigravity",
                machine: "other-pc",
                nodeId: "other-node",
                home: "d2-1p",
                profileId: "google-antigravity:other-node:d2-1p",
                customName: "D2 1p",
                signedIn: true,
                email: null,
                probeStatus: "ok",
                agentIds: [],
                limitHitsToday: 0,
              },
              {
                id: "signin-d1-1p",
                storeId: "home:d1-1p",
                harness: "antigravity",
                machine: "studio-pc",
                nodeId: "node-studio-pc",
                home: "d1-1p",
                profileId: "google-antigravity:node-studio-pc:d1-1p",
                customName: "D1 1p",
                signedIn: true,
                email: null,
                probeStatus: "ok",
                agentIds: [],
                limitHitsToday: 0,
              },
            ],
          },
        };
      }
      return { ok: true, payload: {} };
    });

    renderNewChatPicker("assistant");
    const dialog = await openPicker();
    const toggle = await waitFor(() => dialog.querySelector<HTMLButtonElement>("[data-run-on-toggle]")!);
    await act(async () => {
      fireEvent.click(toggle);
    });
    await waitFor(() => {
      expect(dialog.querySelector('[data-run-on-option="antigravity"]')?.textContent).toContain("D1 1p");
    });

    // Must show D1 1p (belongs to Claude Code Pool), never D2 1p (belongs to Default Pool).
    const agyRow = dialog.querySelector<HTMLButtonElement>('[data-run-on-option="antigravity"]')!;
    expect(agyRow.textContent).toContain("studio-pc · D1 1p");
    expect(agyRow.textContent).not.toContain("D2 1p");

    // Toggle carries aria-controls pointing to the radiogroup id.
    const list = dialog.querySelector<HTMLElement>("[data-run-on-list]")!;
    expect(toggle.getAttribute("aria-controls")).toBe(list.id);
    expect(list.id).toBeTruthy();

    // Radio rows have visible focus ring and 6px icon badge (never rounded-md / 14px).
    const autoBtn = dialog.querySelector<HTMLButtonElement>('[data-run-on-option="auto"]')!;
    expect(autoBtn.className).toContain("focus-visible:ring-2");
    expect(autoBtn.className).toContain("focus-visible:ring-inset");
    expect(agyRow.className).toContain("focus-visible:ring-2");
    expect(agyRow.innerHTML).toContain("rounded-[6px]");
    expect(agyRow.innerHTML).not.toContain("rounded-md");

    // Pick Claude Code: host warning (Notice) and external note must sit OUTSIDE role="radiogroup".
    await act(async () => {
      fireEvent.click(dialog.querySelector<HTMLButtonElement>('[data-run-on-option="claude"]')!);
    });
    const hostWarning = dialog.querySelector<HTMLElement>("[data-run-on-host-warning]")!;
    const externalNote = dialog.querySelector<HTMLElement>("[data-run-on-external-note]")!;
    expect(list.contains(hostWarning)).toBe(false);
    expect(list.contains(externalNote)).toBe(false);
    expect(hostWarning.getAttribute("data-notice")).toBe("warning");
  });

  it("omits Antigravity sub-line when pools.list fails or pool holds no matching sign-in ref", async () => {
    state.gateway.request.mockImplementation(async (method: string) => {
      if (method === "routing.test") return { ok: true, payload: DEFAULT_ROUTE };
      if (method === "routing.eligibleHarnesses") {
        return {
          ok: true,
          payload: {
            pool: { id: "pool-claude", name: "Claude Code Pool" },
            harnesses: [
              { harness: "arc", eligible: true },
              { harness: "antigravity", eligible: true },
            ],
          },
        };
      }
      if (method === "pools.list") return { ok: false, error: { message: "unavailable" } };
      if (method === "harnesses.signIns.list") {
        return {
          ok: true,
          payload: {
            now: Date.now(),
            harness: "antigravity",
            signIns: [
              {
                id: "signin-other",
                storeId: "home:d2-1p",
                harness: "antigravity",
                machine: "other-pc",
                nodeId: "other-node",
                home: "d2-1p",
                profileId: "google-antigravity:other-node:d2-1p",
                customName: "D2 1p",
                signedIn: true,
                email: null,
                probeStatus: "ok",
                agentIds: [],
                limitHitsToday: 0,
              },
            ],
          },
        };
      }
      return { ok: true, payload: {} };
    });

    renderNewChatPicker("assistant");
    const dialog = await openPicker();
    await act(async () => {
      fireEvent.click(await waitFor(() => dialog.querySelector<HTMLButtonElement>("[data-run-on-toggle]")!));
    });
    const agyRow = await waitFor(() => dialog.querySelector<HTMLButtonElement>('[data-run-on-option="antigravity"]')!);
    expect(agyRow.textContent).not.toContain("D2 1p");
    expect(agyRow.textContent).not.toContain("other-pc");
  });

  it("skips unavailable sign-ins from pool.harnessSignIns instead of re-admitting them via harnessSignInRefs", async () => {
    state.gateway.request.mockImplementation(async (method: string) => {
      if (method === "routing.test") {
        return {
          ok: true,
          payload: {
            route: { poolId: "pool-claude", primary: { provider: "openai", model: "gpt-6-sol" }, fallbacks: [], source: "default" },
            effort: [],
            activePool: { id: "pool-claude", name: "Claude Code Pool", source: "agent", exists: true },
            sessionPool: null,
            projectPoolPolicy: null,
          },
        };
      }
      if (method === "routing.eligibleHarnesses") {
        return {
          ok: true,
          payload: {
            pool: { id: "pool-claude", name: "Claude Code Pool" },
            harnesses: [
              { harness: "arc", eligible: true },
              { harness: "antigravity", eligible: true },
            ],
          },
        };
      }
      if (method === "pools.list") {
        return {
          ok: true,
          payload: {
            pools: [
              {
                id: "pool-claude",
                name: "Claude Code Pool",
                harnessSignInRefs: ["google-antigravity:node-studio-pc:d1-1p"],
                harnessSignIns: [
                  {
                    profileId: "google-antigravity:node-studio-pc:d1-1p",
                    nodeId: "node-studio-pc",
                    home: "d1-1p",
                    available: false,
                  },
                ],
              },
            ],
          },
        };
      }
      if (method === "harnesses.signIns.list") {
        return {
          ok: true,
          payload: {
            now: Date.now(),
            harness: "antigravity",
            signIns: [
              {
                id: "signin-d1",
                storeId: "home:d1-1p",
                harness: "antigravity",
                machine: "studio-pc",
                nodeId: "node-studio-pc",
                home: "d1-1p",
                profileId: "google-antigravity:node-studio-pc:d1-1p",
                customName: "D1 1p",
                signedIn: true,
                email: null,
                probeStatus: "ok",
                agentIds: [],
                limitHitsToday: 0,
              },
            ],
          },
        };
      }
      return { ok: true, payload: {} };
    });

    renderNewChatPicker("assistant");
    const dialog = await openPicker();
    await act(async () => {
      fireEvent.click(await waitFor(() => dialog.querySelector<HTMLButtonElement>("[data-run-on-toggle]")!));
    });
    const agyRow = await waitFor(() => dialog.querySelector<HTMLButtonElement>('[data-run-on-option="antigravity"]')!);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(agyRow.textContent).not.toContain("D1 1p");
    expect(agyRow.textContent).not.toContain("studio-pc");
  });

  it("fails closed while reloading on model change and disables Use if newly highlighted model refuses picked harness", async () => {
    const OTHER: ModelChoice = {
      ...fixtureModel("api-mini"),
      id: "gemini-3-pro",
      provider: "google",
      name: "Gemini 3 Pro",
      connected: true,
      effort: SPEC,
    } as ModelChoice;
    state.models = [SOL, OTHER];

    let resolveReload: ((v: { ok: boolean; payload: unknown }) => void) | null = null;
    setGatewayResponder(async (params) => {
      if (params?.entry === "google/gemini-3-pro") {
        return await new Promise((resolve) => {
          resolveReload = resolve;
        });
      }
      return {
        ok: true,
        payload: {
          pool: { id: "default", name: "Default Pool" },
          harnesses: [
            { harness: "arc", eligible: true },
            { harness: "claude", eligible: true },
            { harness: "codex", eligible: true },
          ],
        },
      };
    });

    renderNewChatPicker("assistant");
    const dialog = await openPicker();
    await act(async () => {
      fireEvent.click(await waitFor(() => dialog.querySelector<HTMLButtonElement>("[data-run-on-toggle]")!));
    });
    await waitFor(() => expect(dialog.querySelector('[data-run-on-option="claude"]')).not.toBeNull());

    // Pick Claude Code (Use becomes enabled).
    await act(async () => {
      fireEvent.click(dialog.querySelector<HTMLButtonElement>('[data-run-on-option="claude"]')!);
    });
    expect(dialog.querySelector<HTMLButtonElement>("[data-model-use]")!.disabled).toBe(false);

    // Highlight Gemini 3 Pro: reload is now in flight -> Use MUST disable and stale harness rows must disable.
    const googleTab = dialog.querySelector<HTMLButtonElement>('[data-provider="google"]')!;
    await act(async () => {
      fireEvent.click(googleTab);
    });
    const geminiRow = await waitFor(() => dialog.querySelector<HTMLElement>('[data-model-row="google/gemini-3-pro"]')!);
    await act(async () => {
      fireEvent.click(geminiRow.querySelector<HTMLButtonElement>("[data-picker-item]")!);
    });

    await waitFor(() => expect(resolveReload).not.toBeNull());
    expect(dialog.querySelector<HTMLButtonElement>("[data-model-use]")!.disabled).toBe(true);
    expect(dialog.querySelector<HTMLButtonElement>('[data-run-on-option="codex"]')!.disabled).toBe(true);

    // Resolve reload with Claude Code refused for Gemini 3 Pro -> Use stays disabled, runtime sentence shown, harness not silently swapped.
    await act(async () => {
      resolveReload!({
        ok: true,
        payload: {
          pool: { id: "default", name: "Default Pool" },
          harnesses: [
            { harness: "arc", eligible: true },
            {
              harness: "claude",
              eligible: false,
              code: "harness_model_wire_unsupported",
              reason: "Claude Code cannot reach google/gemini-3-pro.",
            },
            { harness: "codex", eligible: true },
          ],
        },
      });
    });

    await waitFor(() => {
      expect(dialog.querySelector("[data-model-use-bar]")?.textContent).toContain(
        "Claude Code cannot reach google/gemini-3-pro.",
      );
    });
    expect(dialog.querySelector<HTMLButtonElement>("[data-model-use]")!.disabled).toBe(true);
  });

  it("supports keyboard navigation (ArrowDown, ArrowUp, Home, End) skipping refused rows", async () => {
    setGatewayResponder(async () => ({
      ok: true,
      payload: {
        pool: { id: "default", name: "Default Pool" },
        harnesses: [
          { harness: "arc", eligible: true },
          { harness: "claude", eligible: false, code: "pool_harness_not_allowed", reason: "Not allowed." },
          { harness: "codex", eligible: true },
        ],
      },
    }));

    renderNewChatPicker("assistant");
    const dialog = await openPicker();
    await act(async () => {
      fireEvent.click(await waitFor(() => dialog.querySelector<HTMLButtonElement>("[data-run-on-toggle]")!));
    });
    const autoBtn = await waitFor(() => dialog.querySelector<HTMLButtonElement>('[data-run-on-option="auto"]')!);
    const arcBtn = dialog.querySelector<HTMLButtonElement>('[data-run-on-option="arc"]')!;
    const codexBtn = dialog.querySelector<HTMLButtonElement>('[data-run-on-option="codex"]')!;

    autoBtn.focus();
    await act(async () => {
      fireEvent.keyDown(autoBtn, { key: "ArrowDown" });
    });
    expect(arcBtn.getAttribute("aria-checked")).toBe("true");
    expect(document.activeElement).toBe(arcBtn);

    // ArrowDown from Arc must skip refused Claude Code and land on Codex.
    await act(async () => {
      fireEvent.keyDown(arcBtn, { key: "ArrowDown" });
    });
    expect(codexBtn.getAttribute("aria-checked")).toBe("true");
    expect(document.activeElement).toBe(codexBtn);

    // Home returns to Auto; End jumps to Codex.
    await act(async () => {
      fireEvent.keyDown(codexBtn, { key: "Home" });
    });
    expect(autoBtn.getAttribute("aria-checked")).toBe("true");
    await act(async () => {
      fireEvent.keyDown(autoBtn, { key: "End" });
    });
    expect(codexBtn.getAttribute("aria-checked")).toBe("true");
  });

  it("resets drafted runOn when switching agents before start, and clears runOn state on drain", async () => {
    setGatewayResponder(async () => ({
      ok: true,
      payload: {
        pool: { id: "default", name: "Default Pool" },
        harnesses: [{ harness: "arc", eligible: true }, { harness: "claude", eligible: true }],
      },
    }));

    const { rerender } = render(
      <MemoryRouter>
        <ChatModelProvider agentId="agent-a">
          <Probe />
          <div data-composer-model-controls>
            <ModelEffortPicker />
          </div>
        </ChatModelProvider>
      </MemoryRouter>,
    );
    await waitFor(() => expect(document.querySelector("[data-composer-model-trigger]")).not.toBeNull());

    await act(async () => {
      latest.chat.selectRunOn("claude");
    });
    expect(latest.chat.runOn).toBe("claude");

    // Switching agents before start clears runOn and pendingRef.
    rerender(
      <MemoryRouter>
        <ChatModelProvider agentId="agent-b">
          <Probe />
          <div data-composer-model-controls>
            <ModelEffortPicker />
          </div>
        </ChatModelProvider>
      </MemoryRouter>,
    );
    expect(latest.chat.runOn).toBeNull();
    expect(latest.chat.consumePendingSessionSettings().runOn).toBeUndefined();

    // Draining clears runOn state as well as pendingRef.
    await act(async () => {
      latest.chat.selectRunOn("codex");
    });
    expect(latest.chat.runOn).toBe("codex");
    let drained: Record<string, unknown> = {};
    await act(async () => {
      drained = latest.chat.consumePendingSessionSettings();
    });
    expect(drained.runOn).toBe("codex");
    expect(latest.chat.runOn).toBeNull();
  });

  it("hides Run on and skips routing.eligibleHarnesses when disableRunOn is set (remote, hosted, read-only)", async () => {
    setGatewayResponder(async () => ({
      ok: true,
      payload: {
        pool: { id: "default", name: "Default Pool" },
        harnesses: [{ harness: "arc", eligible: true }, { harness: "claude", eligible: true }],
      },
    }));

    render(
      <MemoryRouter>
        <ChatModelProvider agentId="assistant">
          <Probe />
          <div data-composer-model-controls>
            <ModelEffortPicker disableRunOn />
          </div>
        </ChatModelProvider>
      </MemoryRouter>,
    );
    const dialog = await openPicker();
    expect(dialog.querySelector("[data-run-on-section]")).toBeNull();
    expect(state.gateway.request.mock.calls.filter(([m]) => m === "routing.eligibleHarnesses")).toHaveLength(0);
  });

  it("hides stray leading dot when model lead shrinks to clientWidth 0 on phone chip", async () => {
    setGatewayResponder(async () => ({
      ok: true,
      payload: {
        pool: { id: "default", name: "Default Pool" },
        harnesses: [{ harness: "arc", eligible: true }, { harness: "claude", eligible: true }],
      },
    }));

    state.mobile = true;
    renderNewChatPicker("assistant");
    await waitFor(() => expect(document.querySelector("[data-composer-model-trigger]")).not.toBeNull());
    await act(async () => {
      latest.chat.selectRunOn("claude");
    });

    const textContainer = document.querySelector<HTMLElement>("[data-composer-model-text]")!;
    const lead = textContainer.querySelector<HTMLElement>("[data-composer-model-lead]")!;
    const runOnPart = textContainer.querySelector<HTMLElement>("[data-composer-run-on-part]")!;

    // Simulate flex shrinking lead all the way to clientWidth === 0 while textContainer itself fits Claude Code.
    Object.defineProperty(textContainer, "clientWidth", { configurable: true, value: 85 });
    Object.defineProperty(textContainer, "scrollWidth", { configurable: true, value: 85 });
    Object.defineProperty(lead, "clientWidth", { configurable: true, value: 0 });
    Object.defineProperty(lead, "scrollWidth", { configurable: true, value: 70 });

    await act(async () => {
      latest.chat.selectRunOn("codex");
    });
    await act(async () => {
      latest.chat.selectRunOn("claude");
    });

    expect(lead.dataset.partClipped).toBe("true");
    expect(runOnPart.dataset.leadClipped).toBe("true");
  });

  it("hides Run on once a chat has started and strips runOn from sessions.patch", async () => {
    setGatewayResponder(async () => ({
      ok: true,
      payload: {
        pool: { id: "default", name: "Default Pool" },
        harnesses: [
          { harness: "arc", eligible: true },
          { harness: "claude", eligible: true },
        ],
      },
    }));

    renderNewChatPicker("assistant");
    await waitFor(() => {
      expect(document.querySelector("[data-composer-model-trigger]")).not.toBeNull();
    });

    // Stage runOn + effort before start, then run applyPendingSessionSettings (voice startup -> sessions.patch).
    await act(async () => {
      latest.chat.selectRunOn("claude");
      latest.chat.selectEffort("low");
    });
    await act(async () => {
      await latest.chat.applyPendingSessionSettings("agent:assistant:main");
    });
    const patchCall = state.gateway.request.mock.calls.find(([m]) => m === "sessions.patch");
    expect(patchCall).toBeTruthy();
    expect((patchCall?.[1] as Record<string, unknown> | undefined)?.runOn).toBeUndefined();

    // Mark chat started: opening picker must not render Run on or call routing.eligibleHarnesses.
    latest.started.current = true;
    latest.key.current = "agent:assistant:main";
    state.gateway.request.mockClear();

    const dialog = await openPicker();
    expect(dialog.querySelector("[data-run-on-section]")).toBeNull();
    const eligibleCalls = state.gateway.request.mock.calls.filter(
      ([m]) => m === "routing.eligibleHarnesses",
    );
    expect(eligibleCalls).toHaveLength(0);
  });

  it("shows available-row warnings below the detail line in the new-chat picker (Codex, Antigravity with/without computer line, and arbitrary harnesses) while keeping unwarned rows unchanged", async () => {
    const WARNED = "On a Claude sign-in, Anthropic may charge extra usage or refuse.";
    const OWN_MODELS = "Antigravity runs only the models its sign-in offers, and may not have this one.";
    const CUSTOM_CLAUDE_WARNING = "Custom runtime warning on Claude Code.";

    state.gateway.request.mockImplementation(async (method: string) => {
      if (method === "routing.test") return { ok: true, payload: DEFAULT_ROUTE };
      if (method === "routing.eligibleHarnesses") {
        return {
          ok: true,
          payload: {
            pool: { id: "pool-claude", name: "Claude Code Pool" },
            harnesses: [
              { harness: "arc", eligible: true },
              { harness: "claude", eligible: true, warning: CUSTOM_CLAUDE_WARNING },
              { harness: "codex", eligible: true, warning: WARNED },
              { harness: "antigravity", eligible: true, warning: OWN_MODELS },
            ],
          },
        };
      }
      if (method === "pools.list") {
        return {
          ok: true,
          payload: {
            pools: [
              {
                id: "pool-claude",
                name: "Claude Code Pool",
                isDefault: false,
                accountOrder: [],
                strategy: { kind: "inherit" },
                accountCount: 0,
                harnessSignInRefs: ["google-antigravity:node-studio-pc:d1-1p"],
              },
            ],
            defaultPoolId: "default",
            agentPools: {},
            unpooledProfileIds: [],
          },
        };
      }
      if (method === "harnesses.signIns.list") {
        return {
          ok: true,
          payload: {
            now: Date.now(),
            harness: "antigravity",
            signIns: [
              {
                id: "signin-d1-1p",
                storeId: "home:d1-1p",
                harness: "antigravity",
                machine: "studio-pc",
                nodeId: "node-studio-pc",
                home: "d1-1p",
                profileId: "google-antigravity:node-studio-pc:d1-1p",
                customName: "D1 1p",
                signedIn: true,
                email: null,
                probeStatus: "ok",
                agentIds: [],
                limitHitsToday: 0,
              },
            ],
          },
        };
      }
      return { ok: true, payload: {} };
    });

    renderNewChatPicker("assistant");
    const dialog = await openPicker();
    const toggle = await waitFor(() => dialog.querySelector<HTMLButtonElement>("[data-run-on-toggle]")!);
    await act(async () => {
      fireEvent.click(toggle);
    });

    await waitFor(() => expect(dialog.querySelector('[data-run-on-option="codex"]')).not.toBeNull());
    await waitFor(() =>
      expect(dialog.querySelector('[data-run-on-option="antigravity"]')?.textContent).toContain("studio-pc · D1 1p"),
    );

    // Codex keeps "Uses this pool's accounts" and shows the warning below it, selectable and readable by screen readers.
    const codex = dialog.querySelector<HTMLButtonElement>('[data-run-on-option="codex"]')!;
    expect(codex.disabled).toBe(false);
    expect(codex.textContent).toContain("Uses this pool's accounts");
    expect(codex.querySelector("[data-run-on-warning]")?.textContent).toBe(WARNED);
    expect(codex.textContent!.indexOf("Uses this pool's accounts")).toBeLessThan(codex.textContent!.indexOf(WARNED));
    expect(codex).toHaveAccessibleName(new RegExp(WARNED.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));

    // Claude Code shows its arbitrary runtime warning word for word.
    const claude = dialog.querySelector<HTMLButtonElement>('[data-run-on-option="claude"]')!;
    expect(claude.querySelector("[data-run-on-warning]")?.textContent).toBe(CUSTOM_CLAUDE_WARNING);

    // Arc has no warning and renders no warning span.
    const arc = dialog.querySelector<HTMLButtonElement>('[data-run-on-option="arc"]')!;
    expect(arc.querySelector("[data-run-on-warning]")).toBeNull();

    // Antigravity keeps its computer + sign-in line AND shows its warning below it.
    const agy = dialog.querySelector<HTMLButtonElement>('[data-run-on-option="antigravity"]')!;
    expect(agy.disabled).toBe(false);
    expect(agy.textContent).toContain("studio-pc · D1 1p");
    expect(agy.querySelector("[data-run-on-warning]")?.textContent).toBe(OWN_MODELS);
    expect(agy.textContent!.indexOf("studio-pc · D1 1p")).toBeLessThan(agy.textContent!.indexOf(OWN_MODELS));

    // Choosing Codex still works cleanly.
    await act(async () => {
      fireEvent.click(codex);
    });
    expect(codex.getAttribute("aria-checked")).toBe("true");
  });

  it("shows Antigravity warning alone when antigravityDetail is missing, and omits Antigravity when refused", async () => {
    const OWN_MODELS = "Antigravity runs only the models its sign-in offers, and may not have this one.";
    setGatewayResponder(async () => ({
      ok: true,
      payload: {
        pool: { id: "default", name: "Default Pool" },
        harnesses: [
          { harness: "arc", eligible: true },
          { harness: "claude", eligible: true },
          { harness: "codex", eligible: true },
          { harness: "antigravity", eligible: true, warning: OWN_MODELS },
        ],
      },
    }));

    renderNewChatPicker("assistant");
    const dialog = await openPicker();
    const toggle = await waitFor(() => dialog.querySelector<HTMLButtonElement>("[data-run-on-toggle]")!);
    await act(async () => {
      fireEvent.click(toggle);
    });

    await waitFor(() => expect(dialog.querySelector('[data-run-on-option="antigravity"]')).not.toBeNull());
    const agy = dialog.querySelector<HTMLButtonElement>('[data-run-on-option="antigravity"]')!;
    expect(agy.querySelector("[data-run-on-warning]")?.textContent).toBe(OWN_MODELS);
    // Unwarned rows keep exact existing shape with no warning element.
    expect(dialog.querySelector('[data-run-on-option="codex"] [data-run-on-warning]')).toBeNull();
  });

  it("keeps Antigravity, dimmed with the runtime's reason, when only the coder's own sign-in stops it", async () => {
    const EXPIRED = "The Google sign-in of its Google Antigravity account on studio-pc has expired.";
    setGatewayResponder(async () => ({
      ok: true,
      payload: {
        pool: { id: "default", name: "Default Pool" },
        harnesses: [
          { harness: "arc", eligible: true },
          { harness: "antigravity", eligible: false, code: "own_sign_in_refused", reason: EXPIRED },
        ],
      },
    }));
    renderNewChatPicker("assistant");
    const dialog = await openPicker();
    const toggle = await waitFor(() => dialog.querySelector<HTMLButtonElement>("[data-run-on-toggle]")!);
    await act(async () => {
      fireEvent.click(toggle);
    });
    const agy = await waitFor(() => {
      const row = dialog.querySelector<HTMLButtonElement>('[data-run-on-option="antigravity"]');
      expect(row).not.toBeNull();
      return row!;
    });
    expect(agy.disabled).toBe(true);
    expect(dialog.querySelector("[data-run-on-refusal-note]")?.textContent).toBe(EXPIRED);
  });

  /** Codex runs GPT-6 Sol and refuses GPT-6 Luna; Claude Code runs only Anthropic's; OpenAI's are refused for the model. */
  const CODEX_NO_LUNA = "Codex cannot reach openai/gpt-6-luna through Arc's endpoint.";
  const answerPerModel = (params?: Record<string, unknown>) => {
    const entry = params?.entry as string | undefined;
    const claudeRuns = !entry || entry.startsWith("anthropic/");
    return {
      ok: true,
      payload: {
        pool: { id: "default", name: "Default Pool" },
        harnesses: [
          { harness: "arc", eligible: true },
          claudeRuns
            ? { harness: "claude", eligible: true }
            : {
                harness: "claude",
                eligible: false,
                code: "harness_model_wire_unsupported",
                reason: `Claude Code cannot reach ${entry} through Arc's endpoint.`,
              },
          entry === "openai/gpt-6-luna"
            ? { harness: "codex", eligible: false, code: "harness_model_wire_unsupported", reason: CODEX_NO_LUNA }
            : { harness: "codex", eligible: true },
        ],
      },
    };
  };
  const modelNamed = (provider: string, id: string, name: string) =>
    ({ ...fixtureModel("api-mini"), provider, id, name, connected: true, effort: SPEC }) as ModelChoice;
  const rowOf = (dialog: HTMLElement, ref: string) =>
    dialog.querySelector<HTMLElement>(`[data-model-row="${ref}"]`)!;
  const pickOf = (dialog: HTMLElement, ref: string) =>
    rowOf(dialog, ref).querySelector<HTMLButtonElement>("[data-picker-item]")!;
  const click = async (element: HTMLElement) => {
    await act(async () => {
      fireEvent.click(element);
    });
  };
  const openRunOn = async (dialog: HTMLElement) => {
    await click(await waitFor(() => dialog.querySelector<HTMLButtonElement>("[data-run-on-toggle]")!));
    await waitFor(() => expect(dialog.querySelector('[data-run-on-option="codex"]')).not.toBeNull());
  };
  const runOnOption = (dialog: HTMLElement, id: string) =>
    dialog.querySelector<HTMLButtonElement>(`[data-run-on-option="${id}"]`)!;

  it("dims the models the picked harness can't run, with the runtime's reason, and undims them on Auto", async () => {
    state.models = [SOL, modelNamed("openai", "gpt-6-luna", "GPT-6 Luna")];
    setGatewayResponder(async (params) => answerPerModel(params));
    renderNewChatPicker("assistant");
    const dialog = await openPicker();
    await openRunOn(dialog);
    expect(pickOf(dialog, "openai/gpt-6-luna").getAttribute("aria-disabled")).toBeNull();

    await click(runOnOption(dialog, "codex"));
    await waitFor(() =>
      expect(rowOf(dialog, "openai/gpt-6-luna").querySelector("[data-run-on-refusal]")?.textContent).toBe(CODEX_NO_LUNA),
    );
    expect(pickOf(dialog, "openai/gpt-6-luna").getAttribute("aria-disabled")).toBe("true");
    expect(pickOf(dialog, "openai/gpt-6-sol").getAttribute("aria-disabled")).toBeNull();

    // A dimmed model can't be highlighted or applied.
    await click(pickOf(dialog, "openai/gpt-6-luna"));
    await act(async () => {
      fireEvent.keyDown(pickOf(dialog, "openai/gpt-6-luna"), { key: "Enter" });
    });
    expect(rowOf(dialog, "openai/gpt-6-luna").dataset.highlighted).toBeUndefined();
    expect(document.querySelector("[data-model-picker-panel]")).not.toBeNull();

    await click(runOnOption(dialog, "auto"));
    expect(dialog.querySelector("[data-run-on-refusal]")).toBeNull();
    expect(pickOf(dialog, "openai/gpt-6-luna").getAttribute("aria-disabled")).toBeNull();
  });

  it("says so when the models can't be checked, and Enter then highlights a model instead of applying it", async () => {
    state.models = [SOL, modelNamed("openai", "gpt-6-luna", "GPT-6 Luna")];
    setGatewayResponder(async (params) =>
      params?.entry === "openai/gpt-6-luna" ? { ok: false, error: { message: "busy" } } : answerPerModel(params),
    );
    renderNewChatPicker("assistant");
    const dialog = await openPicker();
    await openRunOn(dialog);
    await click(runOnOption(dialog, "codex"));
    await waitFor(() =>
      expect(dialog.querySelector("[data-run-on-unchecked]")?.textContent).toBe(
        "Couldn't check which of these models Codex can run.",
      ),
    );

    await act(async () => {
      fireEvent.keyDown(pickOf(dialog, "openai/gpt-6-luna"), { key: "Enter" });
    });
    expect(document.querySelector("[data-model-picker-panel]")).not.toBeNull();
    expect(rowOf(dialog, "openai/gpt-6-luna").dataset.highlighted).toBe("true");
  });

  it("keeps saying the models can't be checked when the one that failed leaves the view", async () => {
    let report: (entries: { target: Element; isIntersecting: boolean }[]) => void = () => {};
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        constructor(callback: typeof report) {
          report = callback;
        }
        observe() {}
        disconnect() {}
      },
    );
    state.models = [SOL, modelNamed("openai", "gpt-6-luna", "GPT-6 Luna")];
    setGatewayResponder(async (params) =>
      params?.entry === "openai/gpt-6-luna" ? { ok: false, error: { message: "busy" } } : answerPerModel(params),
    );
    renderNewChatPicker("assistant");
    const dialog = await openPicker();
    await openRunOn(dialog);
    await click(runOnOption(dialog, "codex"));
    const luna = rowOf(dialog, "openai/gpt-6-luna");
    await act(async () => report([{ target: luna, isIntersecting: true }]));
    await waitFor(() => expect(dialog.querySelector("[data-run-on-unchecked]")).not.toBeNull());

    // The line itself can push the row out of view: it must not go away for that.
    await act(async () => report([{ target: luna, isIntersecting: false }]));
    expect(dialog.querySelector("[data-run-on-unchecked]")).not.toBeNull();
  });

  it("lets a harness be picked when only the model is in the way, keeps the model with the reason, and holds Use until they fit", async () => {
    const reason = "Claude Code cannot reach openai/gpt-6-sol through Arc's endpoint.";
    state.models = [SOL, modelNamed("anthropic", "claude-opus-5-5", "Claude Opus 5.5")];
    setGatewayResponder(async (params) => answerPerModel(params));
    renderNewChatPicker("assistant");
    const dialog = await openPicker();
    await openRunOn(dialog);
    await click(pickOf(dialog, "openai/gpt-6-sol"));

    await waitFor(() => expect(runOnOption(dialog, "claude").disabled).toBe(false));
    expect(runOnOption(dialog, "claude").querySelector("[data-run-on-model-refusal]")?.textContent).toBe(reason);
    await click(runOnOption(dialog, "claude"));

    // The chosen model stays chosen, says why it can't run, and Use waits.
    expect(runOnOption(dialog, "claude").getAttribute("aria-checked")).toBe("true");
    await waitFor(() =>
      expect(rowOf(dialog, "openai/gpt-6-sol").querySelector("[data-run-on-refusal]")?.textContent).toBe(reason),
    );
    expect(rowOf(dialog, "openai/gpt-6-sol").dataset.highlighted).toBe("true");
    expect(dialog.querySelector("[data-model-use-bar]")?.textContent).toContain(reason);
    expect(dialog.querySelector<HTMLButtonElement>("[data-model-use]")!.disabled).toBe(true);

    // A model it runs frees Use, and the chat starts on both.
    await click(dialog.querySelector<HTMLButtonElement>('[data-provider="anthropic"]')!);
    await click(pickOf(dialog, "anthropic/claude-opus-5-5"));
    await waitFor(() => expect(dialog.querySelector<HTMLButtonElement>("[data-model-use]")!.disabled).toBe(false));
    await click(dialog.querySelector<HTMLButtonElement>("[data-model-use]")!);
    expect(latest.chat.consumePendingSessionSettings().runOn).toBe("claude");
  });

  it("keeps a harness disabled when it is refused without a model too", async () => {
    const reason = "Claude Code is not allowed in this pool.";
    setGatewayResponder(async () => ({
      ok: true,
      payload: {
        pool: { id: "default", name: "Default Pool" },
        harnesses: [
          { harness: "arc", eligible: true },
          { harness: "claude", eligible: false, code: "pool_harness_not_allowed", reason },
          { harness: "codex", eligible: true },
        ],
      },
    }));
    renderNewChatPicker("assistant");
    const dialog = await openPicker();
    await openRunOn(dialog);
    // The question without a model has been asked and answered before the row is judged.
    await waitFor(() =>
      expect(
        state.gateway.request.mock.calls.some(
          ([method, params]) => method === "routing.eligibleHarnesses" && !("entry" in (params as object)),
        ),
      ).toBe(true),
    );
    await act(async () => {});
    expect(runOnOption(dialog, "claude").disabled).toBe(true);
    expect(dialog.querySelector("[data-run-on-refusal-note]")?.textContent).toBe(reason);
  });

  describe("with a harness agent", () => {
    const NEON = "antigravity/gemini-4-neon";
    const AGY: HarnessChatModels = {
      agentId: "agy-pc",
      harness: "antigravity",
      models: [NEON],
      source: "harness",
      agentDefault: NEON,
    };
    const refuses = (harness: string, entry: string) => ({
      harness,
      eligible: false,
      code: "harness_model_incompatible",
      reason: `${harness} cannot run ${entry}.`,
    });
    /** Antigravity runs its own models alone, Claude Code Anthropic's, and Arc and Codex every other one. */
    const answerPerPlace = (params?: Record<string, unknown>) => {
      const entry = params?.entry as string | undefined;
      const runs: Record<string, boolean> = {
        arc: !entry?.startsWith("antigravity/"),
        antigravity: !entry || entry.startsWith("antigravity/"),
        claude: !entry || entry.startsWith("anthropic/"),
        codex: !entry?.startsWith("antigravity/"),
      };
      return {
        ok: true,
        payload: {
          pool: { id: "default", name: "Default Pool" },
          harnesses: Object.entries(runs).map(([harness, eligible]) =>
            eligible ? { harness, eligible } : refuses(harness, entry!),
          ),
        },
      };
    };
    const rowsShown = (dialog: HTMLElement) =>
      [...dialog.querySelectorAll<HTMLElement>("[data-model-row]")].map((row) => row.dataset.modelRow);
    const useButton = (dialog: HTMLElement) => dialog.querySelector<HTMLButtonElement>("[data-model-use]")!;
    const pickPlace = async (dialog: HTMLElement, id: string) => {
      await waitFor(() => expect(runOnOption(dialog, id).disabled).toBe(false));
      await click(runOnOption(dialog, id));
    };
    const openWithRunOn = async () => {
      const dialog = await openPicker();
      await openRunOn(dialog);
      return dialog;
    };

    beforeEach(() => {
      state.models = [SOL, modelNamed("openai", "gpt-6-luna", "GPT-6 Luna"), modelNamed("anthropic", "claude-opus-5-5", "Claude Opus 5.5")];
      setGatewayResponder(async (params) => answerPerPlace(params));
    });

    it("lists an ordinary chat's models once Arc is picked, and starts the chat there on the one chosen", async () => {
      renderNewChatPicker("agy-pc", AGY);
      const dialog = await openWithRunOn();
      expect(rowsShown(dialog)).toEqual([NEON]);
      expect(dialog.querySelector("[data-effort-shape]")).toBeNull();

      await pickPlace(dialog, "arc");
      await waitFor(() => expect(rowsShown(dialog)).toEqual(expect.arrayContaining(["openai/gpt-6-sol", "openai/gpt-6-luna"])));
      expect(rowsShown(dialog)).not.toContain(NEON);
      expect(dialog.querySelector("[data-effort-shape]")).not.toBeNull();

      await click(pickOf(dialog, "openai/gpt-6-luna"));
      await waitFor(() => expect(useButton(dialog).disabled).toBe(false));
      await click(useButton(dialog));
      expect(latest.chat.consumePendingSessionSettings()).toMatchObject({ runOn: "arc", model: "openai/gpt-6-luna" });
    });

    const OWN: HarnessChatModels = { ...AGY, agentId: "studio-coder" };
    const withOwnSignIn = (code: string, reason: string) =>
      setGatewayResponder(async (params) => {
        const answer = answerPerPlace(params);
        const harnesses = answer.payload.harnesses.map((row) =>
          row.harness === "antigravity" && row.eligible && !(code === "own_sign_in_quota_held" && params?.entry)
            ? { harness: "antigravity", eligible: false, code, reason }
            : row,
        );
        return { ...answer, payload: { ...answer.payload, harnesses } };
      });

    it("says the coder's own sign-in has expired whichever model is highlighted", async () => {
      withOwnSignIn("own_sign_in_refused", "The Google sign-in on studio-pc has expired.");
      renderNewChatPicker(OWN.agentId, OWN);
      const dialog = await openWithRunOn();
      const reasons = () =>
        [...dialog.querySelectorAll("[data-run-on-refusal-note]")].map((note) => note.textContent);
      await waitFor(() => expect(reasons()).toContain("The Google sign-in on studio-pc has expired."));
      await pickPlace(dialog, "arc");
      await waitFor(() => expect(rowsShown(dialog)).toContain("openai/gpt-6-luna"));
      await click(pickOf(dialog, "openai/gpt-6-luna"));
      await waitFor(() => expect(reasons()).toContain("The Google sign-in on studio-pc has expired."));
      expect(runOnOption(dialog, "antigravity").disabled).toBe(true);
    });

    it("lets Antigravity be picked while only the coder's own model is held for quota", async () => {
      withOwnSignIn("own_sign_in_quota_held", "Gemini 5-hour quota is at 2% on studio-pc.");
      renderNewChatPicker(OWN.agentId, OWN);
      const dialog = await openWithRunOn();
      await pickPlace(dialog, "arc");
      await waitFor(() => expect(rowsShown(dialog)).toContain("openai/gpt-6-luna"));
      await click(pickOf(dialog, "openai/gpt-6-luna"));
      await waitFor(() => expect(runOnOption(dialog, "antigravity")?.disabled).toBe(false));
    });

    it("lets it be picked with no model highlighted too, while only the coder's own model is held", async () => {
      const held = "Gemini 5-hour quota is at 2% on studio-pc.";
      state.purposes = { purposes: { judgement: { providers: [{ usable: true, default: "a/b" }] } }, auto: { routable: true } };
      withOwnSignIn("own_sign_in_quota_held", held);
      renderNewChatPicker(OWN.agentId, OWN);
      const dialog = await openWithRunOn();
      await pickPlace(dialog, "arc");
      await click(await within(dialog).findByRole("radio", { name: "Auto" }));
      await waitFor(() =>
        expect(runOnOption(dialog, "antigravity")?.querySelector("[data-run-on-model-refusal]")?.textContent).toBe(held),
      );
      expect(runOnOption(dialog, "antigravity").disabled).toBe(false);
    });

    it("shows the harness's own models again at the usual place, and drops what was picked for Arc", async () => {
      renderNewChatPicker("agy-pc", AGY);
      await act(async () => {
        latest.chat.selectRunOn("arc");
        latest.chat.selectModel("openai/gpt-6-luna", "low");
      });
      const dialog = await openWithRunOn();
      expect(rowsShown(dialog)).toContain("openai/gpt-6-luna");

      await click(runOnOption(dialog, "auto"));
      expect(rowsShown(dialog)).toEqual([NEON]);
      await waitFor(() => expect(useButton(dialog).disabled).toBe(false));
      await click(useButton(dialog));
      const sent = latest.chat.consumePendingSessionSettings();
      expect(sent.runOn).toBeUndefined();
      expect(sent.model).toBeUndefined();
      expect(sent.thinkingLevel).toBeUndefined();
    });

    it("keeps the harness's own pick when Arc is only looked at", async () => {
      renderNewChatPicker("agy-pc", AGY);
      await act(async () => latest.chat.selectModel(NEON));
      const dialog = await openWithRunOn();
      await pickPlace(dialog, "arc");
      // The model chosen stays chosen, with the reason, until one that Arc runs is picked.
      await waitFor(() =>
        expect(dialog.querySelector("[data-model-use-bar]")?.textContent).toContain(`arc cannot run ${NEON}.`),
      );
      expect(useButton(dialog).disabled).toBe(true);
      await click(runOnOption(dialog, "auto"));
      expect(rowsShown(dialog)).toEqual([NEON]);
      expect(latest.chat.consumePendingSessionSettings()).toEqual({ model: NEON });
    });

    it("names a model for another harness, and offers it no routing of Arc's", async () => {
      renderNewChatPicker("agy-pc", AGY);
      const dialog = await openWithRunOn();
      await pickPlace(dialog, "claude");
      await waitFor(() =>
        expect(dialog.querySelector("[data-model-use-bar]")?.textContent).toContain(`claude cannot run ${NEON}.`),
      );
      expect(useButton(dialog).disabled).toBe(true);
      expect(within(dialog).queryByRole("radio", { name: "Your routing" })).toBeNull();

      await click(dialog.querySelector<HTMLButtonElement>('[data-provider="anthropic"]')!);
      await click(pickOf(dialog, "anthropic/claude-opus-5-5"));
      await waitFor(() => expect(useButton(dialog).disabled).toBe(false));
      await click(useButton(dialog));
      expect(latest.chat.consumePendingSessionSettings()).toMatchObject({
        runOn: "claude",
        model: "anthropic/claude-opus-5-5",
      });
    });

    const askedPools = () =>
      state.gateway.request.mock.calls
        .filter(([method]) => method === "routing.eligibleHarnesses")
        .map(([, params]) => (params as { poolId?: string }).poolId);

    it("never offers Arc's routing for another harness while the harness's own list is unread", async () => {
      renderNewChatPicker("agy-pc", { ...AGY, models: [], agentDefault: undefined, source: "none" });
      await act(async () => {
        latest.chat.selectRunOn("arc");
        latest.chat.selectModel("openai/gpt-6-luna", "low");
      });
      const dialog = await openWithRunOn();
      await act(async () => latest.chat.selectModel(null));
      await pickPlace(dialog, "claude");
      await waitFor(() =>
        expect(dialog.querySelector("[data-model-use-bar]")?.textContent).toContain("Choose a model for Claude Code."),
      );
      expect(within(dialog).queryByRole("radio", { name: "Your routing" })).toBeNull();
      expect(useButton(dialog).disabled).toBe(true);

      await act(async () => latest.chat.selectModel("openai/gpt-6-luna", "low"));
      await click(runOnOption(dialog, "auto"));
      await waitFor(() => expect(useButton(dialog).disabled).toBe(false));
      await click(useButton(dialog));
      expect(latest.chat.consumePendingSessionSettings()).toEqual({});
    });

    it("leaves the pool to the runtime, and lists another harness's models by the pool it names", async () => {
      setGatewayResponder(async (params) => {
        const answer = answerPerPlace(params);
        return { ...answer, payload: { ...answer.payload, pool: { id: "agy-pool", name: "Agy Pool" } } };
      });
      renderNewChatPicker("agy-pc", AGY);
      const dialog = await openWithRunOn();
      const section = () => dialog.querySelector("[data-run-on-section]")!.textContent;
      expect(section()).toContain("Agy Pool");
      await pickPlace(dialog, "claude");
      await waitFor(() => expect(state.listPool).toBe("agy-pool"));
      // On Arc the routing's pool pays, so the one the start is checked against isn't named as the payer.
      await click(runOnOption(dialog, "arc"));
      await waitFor(() => expect(state.listPool).toBe("default"));
      expect(section()).not.toContain("Agy Pool");
      // Claude Code and Codex would still run on that pool's accounts, and still say so.
      for (const id of ["claude", "codex"]) {
        await waitFor(() => expect(runOnOption(dialog, id).textContent).toContain("Uses this pool's accounts"));
      }
      expect(askedPools().every((pool) => pool === undefined)).toBe(true);
    });

    it("takes an answer that names no pool, as a harness with its own list gives", async () => {
      setGatewayResponder(async (params) => {
        const { harnesses } = answerPerPlace(params).payload;
        return { ok: true, payload: { harnesses } };
      });
      renderNewChatPicker("agy-pc", AGY);
      const dialog = await openWithRunOn();
      expect(dialog.querySelector("[data-run-on-error]")).toBeNull();
      // No pool, so no row speaks of "this pool", nor does the heading once one is picked.
      await pickPlace(dialog, "claude");
      await pickPlace(dialog, "codex");
      expect(dialog.querySelector("[data-run-on-section]")!.textContent).not.toContain("this pool's accounts");
      await pickPlace(dialog, "arc");
    });

    it("asks with a pool picked for the chat in every place, since the first message carries it", async () => {
      renderNewChatPicker("agy-pc", AGY);
      await act(async () => {
        latest.chat.selectRunOn("arc");
        await latest.chat.selectPool("picked");
      });
      const dialog = await openWithRunOn();
      expect(askedPools()).toContain("picked");

      state.gateway.request.mockClear();
      await click(runOnOption(dialog, "auto"));
      await waitFor(() => expect(askedPools().length).toBeGreaterThan(0));
      expect(askedPools().every((pool) => pool === "picked")).toBe(true);
      expect(latest.chat.consumePendingSessionSettings().poolId).toBe("picked");
    });

    it("runs Antigravity with no model named, says so, and leaves a level picked on Arc behind", async () => {
      const opus = "anthropic/claude-opus-5-5";
      renderNewChatPicker("coder", { agentId: "coder", harness: "claude", models: [opus], source: "arc", agentDefault: opus });
      await act(async () => {
        latest.chat.selectRunOn("arc");
        latest.chat.selectEffort("low");
      });
      const dialog = await openWithRunOn();
      await pickPlace(dialog, "antigravity");
      await waitFor(() =>
        expect(dialog.querySelector("[data-model-use-bar]")?.textContent).toContain(
          "The model is chosen when the chat starts.",
        ),
      );
      expect(within(dialog).getByRole("radio", { name: "Its choice" })).toBeInTheDocument();
      expect(within(dialog).queryByRole("radio", { name: "Your routing" })).toBeNull();
      expect(dialog.querySelector("[data-effort-shape]")).toBeNull();
      await waitFor(() => expect(useButton(dialog).disabled).toBe(false));
      await click(useButton(dialog));
      expect(latest.chat.consumePendingSessionSettings()).toEqual({ runOn: "antigravity" });
    });

    it("drops the level with the model when a chat on Antigravity goes back to none named", async () => {
      const opus = "anthropic/claude-opus-5-5";
      renderNewChatPicker("coder", { agentId: "coder", harness: "claude", models: [opus], source: "arc", agentDefault: opus });
      await act(async () => {
        latest.chat.selectRunOn("antigravity");
        latest.chat.selectModel(NEON, "low");
      });
      const dialog = await openPicker();
      await click(within(dialog).getByRole("radio", { name: "Its choice" }));
      await waitFor(() => expect(useButton(dialog).disabled).toBe(false));
      await click(useButton(dialog));
      expect(latest.chat.consumePendingSessionSettings()).toEqual({ runOn: "antigravity" });
    });

    /** Every place runs every model, as the runtime answers where it doesn't know better. */
    const allowEverything = () =>
      setGatewayResponder(async () => ({
        ok: true,
        payload: { harnesses: ["arc", "claude", "codex", "antigravity"].map((harness) => ({ harness, eligible: true })) },
      }));

    it("offers no level on Antigravity for a highlighted model, and sends none", async () => {
      allowEverything();
      const opus = "anthropic/claude-opus-5-5";
      renderNewChatPicker("coder", { agentId: "coder", harness: "claude", models: [opus], source: "arc", agentDefault: opus });
      const dialog = await openWithRunOn();
      await pickPlace(dialog, "antigravity");
      await click(dialog.querySelector<HTMLButtonElement>('[data-provider="anthropic"]')!);
      await click(pickOf(dialog, opus));
      expect(dialog.querySelector("[data-effort-shape]")).toBeNull();
      await click(within(dialog).getByRole("radio", { name: "Its choice" }));
      await waitFor(() => expect(useButton(dialog).disabled).toBe(false));
      await click(useButton(dialog));
      expect(latest.chat.consumePendingSessionSettings()).toEqual({ runOn: "antigravity" });
    });

    it("holds Use on Arc for a harness's own model the check lets through, until one from the list is chosen", async () => {
      allowEverything();
      renderNewChatPicker("agy-pc", AGY);
      await act(async () => latest.chat.selectModel(NEON));
      const dialog = await openWithRunOn();
      await pickPlace(dialog, "arc");
      await waitFor(() =>
        expect(dialog.querySelector("[data-model-use-bar]")?.textContent).toContain("isn't in Arc's list."),
      );
      expect(useButton(dialog).disabled).toBe(true);
      // No provider in Arc's list has the chosen model, so the list opens on the first one, Claude.
      await click(dialog.querySelector<HTMLButtonElement>('[data-provider="openai"]')!);
      await click(pickOf(dialog, "openai/gpt-6-luna"));
      await waitFor(() => expect(useButton(dialog).disabled).toBe(false));
      await click(useButton(dialog));
      expect(latest.chat.consumePendingSessionSettings()).toMatchObject({ runOn: "arc", model: "openai/gpt-6-luna" });
    });

    it("says that the model can't be checked when Arc's list fails to load, and holds Use", async () => {
      allowEverything();
      state.models = [];
      state.listError = "failed";
      renderNewChatPicker("agy-pc", AGY);
      await act(async () => latest.chat.selectModel(NEON));
      const dialog = await openWithRunOn();
      await pickPlace(dialog, "arc");
      await waitFor(() =>
        expect(dialog.querySelector("[data-model-use-bar]")?.textContent).toContain(
          "Arc's model list couldn't be loaded, so this model can't be checked.",
        ),
      );
      expect(useButton(dialog).disabled).toBe(true);
    });

    it.each([
      { to: "the usual place", runOn: null },
      { to: "another harness", runOn: "codex" },
    ])("names the pool picked on Arc after a move to $to, since it goes with the first message", async ({ runOn }) => {
      const pool = (id: string, name: string) => ({ id, name, isDefault: id === "default", accountOrder: [] });
      state.gateway.request.mockImplementation(async (method: string) => {
        if (method === "routing.test") return { ok: true, payload: DEFAULT_ROUTE };
        if (method === "pools.list") {
          const pools = [pool("default", "Default Pool"), pool("picked", "Picked Pool")];
          return { ok: true, payload: { defaultPoolId: "default", pools, agentPools: {} } };
        }
        if (method === "harnesses.pool.get") {
          return { ok: true, payload: { poolId: "default", poolName: "Default Pool", transportMode: "endpoint-routed" } };
        }
        return { ok: false, error: { message: `unknown method: ${method}` } };
      });
      render(
        <MemoryRouter>
          <ChatModelProvider agentId="coder-claude">
            <Probe />
            <HarnessPoolChip harness="claude" />
          </ChatModelProvider>
        </MemoryRouter>,
      );
      const named = () =>
        document.querySelector<HTMLElement>("[data-composer-pool-trigger]")?.dataset.composerPoolReadonly;
      await waitFor(() => expect(named()).toBe("default"));

      await act(async () => {
        latest.chat.selectRunOn("arc");
        await latest.chat.selectPool("picked");
      });
      await act(async () => latest.chat.selectRunOn(runOn));
      expect(named()).toBe("picked");
      expect(latest.chat.peekPendingSessionSettings().poolId).toBe(named());

      // Cleared on Arc, nothing goes with the message and the harness's own pool is named again.
      await act(async () => {
        await latest.chat.selectPool(null);
      });
      expect(named()).toBe("default");
      expect(latest.chat.peekPendingSessionSettings().poolId).toBeUndefined();
    });

    it("keeps a started chat on its harness's own models", async () => {
      renderNewChatPicker("agy-pc", AGY);
      await act(async () => {
        latest.chat.selectRunOn("arc");
        latest.started.current = true;
        latest.key.current = "agent:agy-pc:acp:started";
      });
      const dialog = await openPicker();
      expect(rowsShown(dialog)).toEqual([NEON]);
      expect(dialog.querySelector("[data-run-on-section]")).toBeNull();
    });
  });

  describe("with Antigravity picked for an agent of another usual place", () => {
    const OPUS = "anthropic/claude-opus-5-5";
    const LEVELS = { levels: ["low", "high", "xhigh"], native: "high", default: "high" } as ModelEffortSpec;
    const entries = () =>
      state.gateway.request.mock.calls
        .filter(([method]) => method === "routing.eligibleHarnesses")
        .map(([, params]) => (params as { entry?: string }).entry);
    const allow = () =>
      setGatewayResponder(async () => ({
        ok: true,
        payload: {
          pool: { id: "default", name: "Default Pool" },
          harnesses: ["arc", "claude", "codex", "antigravity"].map((harness) => ({ harness, eligible: true })),
        },
      }));
    const useIt = async (dialog: HTMLElement) => {
      const button = dialog.querySelector<HTMLButtonElement>("[data-model-use]")!;
      await waitFor(() => expect(button.disabled).toBe(false));
      await click(button);
    };

    beforeEach(() => {
      allow();
      rememberHarnessAgents([]);
      state.models = [SOL, { ...modelNamed("anthropic", "claude-opus-5-5", "Claude Opus 5.5"), effort: LEVELS, billing: "pay_per_use" } as ModelChoice];
    });

    it("sends the model and no level, and has the level again back on Arc", async () => {
      renderNewChatPicker("assistant");
      await act(async () => latest.chat.selectModel(OPUS, "xhigh"));
      let dialog = await openPicker();
      await openRunOn(dialog);
      await click(runOnOption(dialog, "antigravity"));
      expect(dialog.querySelector("[data-effort-shape]")).toBeNull();
      await useIt(dialog);
      expect(latest.chat.peekPendingSessionSettings()).toEqual({ runOn: "antigravity", model: OPUS });
      expect(document.querySelector("[data-composer-effort-label]")).toBeNull();

      dialog = await openPicker();
      await openRunOn(dialog);
      await click(runOnOption(dialog, "arc"));
      await useIt(dialog);
      expect(latest.chat.consumePendingSessionSettings()).toEqual({ runOn: "arc", model: OPUS, thinkingLevel: "xhigh" });
    });

    it("asks with no model when none is named, and says when it is chosen", async () => {
      renderNewChatPicker("assistant");
      const dialog = await openPicker();
      await openRunOn(dialog);
      await waitFor(() => expect(entries()).toContain("openai/gpt-6-sol"));
      await click(runOnOption(dialog, "antigravity"));
      await waitFor(() => expect(entries()).toContain(undefined));
      expect(dialog.querySelector("[data-model-use-bar]")?.textContent).toContain("The model is chosen when the chat starts.");
      await useIt(dialog);
      expect(latest.chat.consumePendingSessionSettings()).toEqual({ runOn: "antigravity" });
    });

    it("names no model of routing's on the closed button when none is named", async () => {
      renderNewChatPicker("assistant");
      await act(async () => latest.chat.selectRunOn("antigravity"));
      expect(document.querySelector("[data-composer-model-label]")?.textContent).toBe("Its choice");
      expect(document.querySelector("[data-composer-model-actor]")).toBeNull();
      await act(async () => latest.chat.selectModel(OPUS));
      expect(document.querySelector("[data-composer-model-label]")?.textContent).toBe("Claude Opus 5.5");
    });

    it("does not apply an Auto that was only highlighted", async () => {
      state.purposes = { purposes: { judgement: { providers: [{ usable: true, default: "a/b" }] } }, auto: { routable: true } };
      renderNewChatPicker("assistant");
      const dialog = await openPicker();
      await click(within(dialog).getByRole("radio", { name: "Auto" }));
      await openRunOn(dialog);
      await click(runOnOption(dialog, "antigravity"));
      expect(within(dialog).getByRole("radio", { name: "Its choice" })).toHaveAttribute("aria-checked", "true");
      await useIt(dialog);
      expect(latest.chat.consumePendingSessionSettings()).toEqual({ runOn: "antigravity" });
    });

    it("sends the plain model when the row of a variant stored on Arc is clicked again", async () => {
      state.models = [SOL, { ...state.models[1], effortVariants: { high: "claude-opus-5-5-high" }, foldedIds: ["claude-opus-5-5-high"] } as ModelChoice];
      renderNewChatPicker("assistant");
      await act(async () => latest.chat.selectModel(`${OPUS}-high`));
      const dialog = await openPicker();
      await openRunOn(dialog);
      await click(runOnOption(dialog, "antigravity"));
      await click(dialog.querySelector<HTMLButtonElement>('[data-provider="anthropic"]')!);
      await click(pickOf(dialog, OPUS));
      await useIt(dialog);
      expect(latest.chat.consumePendingSessionSettings()).toEqual({ runOn: "antigravity", model: OPUS });
    });

    it("shows the sign-in's plan in place of Arc's billing", async () => {
      renderNewChatPicker("assistant");
      await act(async () => latest.chat.selectModel(OPUS));
      expect(document.querySelector("[data-composer-model-billing]")).not.toBeNull();
      const dialog = await openPicker();
      expect(rowOf(dialog, OPUS).textContent).toContain("Pay per use");
      await openRunOn(dialog);
      await click(runOnOption(dialog, "antigravity"));
      expect(rowOf(dialog, OPUS).textContent).not.toContain("Pay per use");
      expect(rowOf(dialog, OPUS).textContent).toContain("In your plan");
      await useIt(dialog);
      expect(document.querySelector("[data-composer-model-billing]")).toBeNull();
    });

    it.each([
      ["one sign-in", ["one"], undefined, true],
      ["two sign-ins", ["one", "two"], undefined, false],
      ["one sign-in, for an agent that runs there", ["one"], "antigravity", false],
    ])("names the sign-in only where the start can use no other: %s", async (_when, homes, usual, named) => {
      if (usual) rememberHarnessAgents([{ id: "assistant", harness: { id: usual } as AgentHarness }]);
      const answer = state.gateway.request.getMockImplementation()!;
      const profileId = (home: string) => `google-antigravity:node-pc:${home}`;
      state.gateway.request.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
        if (method === "pools.list") {
          return { ok: true, payload: { pools: [{ id: "default", name: "Default Pool", harnessSignInRefs: homes.map(profileId) }] } };
        }
        if (method !== "harnesses.signIns.list") return await answer(method, params);
        const signIns = homes.map((home) => ({ nodeId: "node-pc", home, machine: "studio-pc", profileId: profileId(home), customName: `Sign-in ${home}`, signedIn: true }));
        return { ok: true, payload: { harness: "antigravity", signIns } };
      });
      renderNewChatPicker("assistant");
      const dialog = await openPicker();
      await openRunOn(dialog);
      await waitFor(() => expect(state.gateway.request).toHaveBeenCalledWith("harnesses.signIns.list", { harness: "antigravity" }));
      await act(async () => {});
      expect(runOnOption(dialog, "antigravity").textContent?.includes("Sign-in one")).toBe(named);
    });
  });
});

describe("Fast and Run on: a coding harness is never told of Fast", () => {
  const LINE = "Fast answers sooner and costs twice the price.";
  const fast = () => screen.queryByRole("switch", { name: /Fast mode/ });
  const cost = () => document.querySelector("[data-fast-cost]");
  const bar = () => document.querySelector("[data-model-use-bar]");

  beforeEach(() => {
    state.models = [{ ...SOL, effort: { ...SPEC, toggles: { fast: true } } }];
    state.providers = [
      { id: "openai:work", provider: "openai", source: "profile", type: "api_key", accountKind: "api" },
    ];
    setGatewayResponder(async () => ({
      ok: true,
      payload: {
        pool: { id: "default", name: "Default Pool" },
        harnesses: ["arc", "claude", "codex", "antigravity"].map((harness) => ({ harness, eligible: true })),
      },
    }));
  });

  /** Opens the picker with its Run on list, and gives a way to highlight a place in it. */
  async function openRunOn() {
    const dialog = await openPicker();
    await act(async () => {
      fireEvent.click(dialog.querySelector<HTMLButtonElement>("[data-run-on-toggle]")!);
    });
    await waitFor(() => expect(dialog.querySelector('[data-run-on-option="claude"]')).not.toBeNull());
    return async (place: string) => {
      await act(async () => {
        fireEvent.click(dialog.querySelector<HTMLButtonElement>(`[data-run-on-option="${place}"]`)!);
      });
    };
  }
  const use = () =>
    act(async () => {
      fireEvent.click(document.querySelector<HTMLButtonElement>("[data-model-use]")!);
    });

  it.each(["claude", "codex", "antigravity"])("hides the switch and its cost on %s, and keeps both on Auto and Arc", async (harness) => {
    renderNewChatPicker("assistant");
    const highlight = await openRunOn();
    expect(fast()).toBeInTheDocument();
    expect(cost()).toHaveTextContent(LINE);
    await highlight(harness);
    expect(fast()).toBeNull();
    expect(cost()).toBeNull();
    await highlight("arc");
    expect(fast()).toBeInTheDocument();
    expect(cost()).toHaveTextContent(LINE);
  });

  it("leaves Fast's price out of the note under Effort where the switch is gone", async () => {
    const thinks = "Always thinks; reasoning cannot be switched off.";
    const price = "Fast mode needs an API key and bills at twice the standard price.";
    state.models = [{ ...SOL, effort: { ...SPEC, toggles: { fast: true }, note: `${thinks} ${price}` } }];
    const note = () => document.querySelector("[data-effort-note]");
    renderNewChatPicker("assistant");
    const highlight = await openRunOn();
    expect(note()).toHaveTextContent(`${thinks} ${price}`);
    await highlight("claude");
    expect(note()).toHaveTextContent(thinks);
    expect(note()).not.toHaveTextContent(/fast mode/i);
    await highlight("arc");
    expect(note()).toHaveTextContent(`${thinks} ${price}`);
  });

  it("shows Fast on again, with its cost, when a chat that had it on goes back to Arc", async () => {
    renderNewChatPicker("assistant");
    await waitFor(() => expect(latest.chat.modelReady).toBe(true));
    act(() => {
      latest.chat.selectFast(true);
      latest.chat.selectRunOn("claude");
    });
    const highlight = await openRunOn();
    expect(fast()).toBeNull();
    await highlight("arc");
    expect(fast()).toHaveAttribute("aria-checked", "true");
    expect(cost()).toHaveTextContent(LINE);
  });

  it("reads a highlighted Auto before the harness the chat is set to", async () => {
    renderNewChatPicker("assistant");
    await waitFor(() => expect(latest.chat.modelReady).toBe(true));
    act(() => latest.chat.selectRunOn("codex"));
    const highlight = await openRunOn();
    expect(fast()).toBeNull();
    await highlight("auto");
    expect(fast()).toBeInTheDocument();
    expect(cost()).toHaveTextContent(LINE);
  });

  it("shows a harness agent's new chat the switch on Arc alone", async () => {
    const usual: HarnessChatModels = {
      agentId: "agy-pc",
      harness: "antigravity",
      models: ["openai/gpt-6-sol"],
      source: "harness",
      agentDefault: "openai/gpt-6-sol",
    };
    renderNewChatPicker(usual.agentId, usual);
    const highlight = await openRunOn();
    expect(fast()).toBeNull();
    await highlight("arc");
    expect(fast()).toBeInTheDocument();
    expect(cost()).toHaveTextContent(LINE);
    // Another harness takes the model's levels, and still no Fast.
    await highlight("codex");
    expect(document.querySelector("[data-effort-shape]")).not.toBeNull();
    expect(fast()).toBeNull();
    expect(cost()).toBeNull();
  });

  it("carries no Fast mark on the closed button while the chat is set to a harness", async () => {
    renderNewChatPicker("assistant");
    await waitFor(() => expect(latest.chat.modelReady).toBe(true));
    const mark = () => screen.queryByText(", fast mode on");
    act(() => latest.chat.selectFast(true));
    expect(mark()).toBeInTheDocument();
    act(() => latest.chat.selectRunOn("claude"));
    expect(mark()).toBeNull();
    act(() => latest.chat.selectRunOn("arc"));
    expect(mark()).toBeInTheDocument();
  });

  it("drops a Fast change not applied yet once a harness is highlighted", async () => {
    renderNewChatPicker("assistant");
    const highlight = await openRunOn();
    fireEvent.click(fast()!);
    expect(bar()).toHaveTextContent("Use to turn Fast on for GPT-6 Sol.");
    await highlight("claude");
    expect(bar()).toHaveTextContent("Use to run this chat on Claude Code.");
    await use();
    const drained = latest.chat.consumePendingSessionSettings();
    expect(drained.runOn).toBe("claude");
    expect("fastMode" in drained).toBe(false);
    expect("fastModeCostShown" in drained).toBe(false);
  });
});

describe("Run on Arc, where the agent's first model is set to a coding app", () => {
  const OPUS = "anthropic/claude-opus-5-5";
  const SOL_REF = "openai/gpt-6-sol";
  const routeTo = (ref: string) => {
    const [provider, model] = ref.split("/");
    return {
      route: { poolId: "default", primary: { provider, model }, fallbacks: [], source: "rule" },
      effort: [{ model: ref, level: "high", source: "default" }],
    };
  };
  const chip = () => document.querySelector("[data-composer-model-trigger]")!.textContent;
  const payPerUse = () => document.querySelector("[data-composer-model-billing]");
  const routeReads = () => state.gateway.request.mock.calls.filter(([method]) => method === "routing.test").length;
  let started = false;

  beforeEach(() => {
    started = false;
    const effort = { ...SPEC, toggles: { fast: true } };
    state.models = [
      { ...SOL, effort, billing: "pay_per_use" } as ModelChoice,
      { ...SOL, id: "claude-opus-5-5", provider: "anthropic", name: "Claude Opus 5.5", effort: SPEC } as ModelChoice,
    ];
    state.gateway.request.mockImplementation(async (method: string) => {
      if (method === "routing.test") {
        return { ok: true, payload: started ? routeTo(SOL_REF) : { ...routeTo(OPUS), onArc: routeTo(SOL_REF) } };
      }
      if (method === "routing.eligibleHarnesses") {
        const harnesses = ["arc", "claude", "codex"].map((harness) => ({ harness, eligible: true }));
        return { ok: true, payload: { pool: { id: "default", name: "Default Pool" }, harnesses } };
      }
      return { ok: true, payload: {} };
    });
  });

  it("names Arc's own model, what it costs and its Fast switch once Arc is highlighted, and again without it", async () => {
    renderNewChatPicker("assistant");
    await waitFor(() => expect(chip()).toContain("Claude Opus 5.5"));
    const dialog = await openPicker();
    await act(async () => {
      fireEvent.click(dialog.querySelector<HTMLButtonElement>("[data-run-on-toggle]")!);
    });
    await waitFor(() => expect(dialog.querySelector('[data-run-on-option="arc"]')).not.toBeNull());
    const reads = routeReads();
    const highlight = (place: string) =>
      act(async () => {
        fireEvent.click(dialog.querySelector<HTMLButtonElement>(`[data-run-on-option="${place}"]`)!);
      });
    const fast = () => within(dialog).queryByRole("switch", { name: /Fast mode/ });
    expect(fast()).toBeNull();
    await highlight("arc");
    expect(fast()).toBeInTheDocument();
    // Only highlighted: the chat itself still starts on the first model.
    expect(latest.chat.effectiveModel).toBe(OPUS);
    await highlight("auto");
    expect(fast()).toBeNull();
    expect(routeReads()).toBe(reads);
  });

  it("shows Arc's own model on the closed button once Arc is applied, and that it is paid per use", async () => {
    renderNewChatPicker("assistant");
    await waitFor(() => expect(chip()).toContain("Claude Opus 5.5"));
    expect(payPerUse()).toBeNull();
    act(() => latest.chat.selectRunOn("arc"));
    expect(latest.chat).toMatchObject({ effectiveModel: SOL_REF, routingModel: SOL_REF });
    expect(chip()).toContain("GPT-6 Sol");
    expect(payPerUse()).not.toBeNull();
    act(() => latest.chat.selectRunOn("claude"));
    expect(latest.chat.routingModel).toBe(OPUS);
  });

  describe("as the chat starts", () => {
    const KEY = "agent:assistant:aa:new-1";
    /** The page reports the run before the message reaches the runtime, so the read made then still answers "not started". */
    async function send(picks: Record<string, unknown>) {
      renderNewChatPicker("assistant");
      act(() => latest.chat.restoreChatChoice({ sessionKey: KEY, pin: null, chosenBy: null }));
      await waitFor(() => expect(chip()).toContain("Claude Opus 5.5"));
      if (picks.runOn) act(() => latest.chat.selectRunOn(picks.runOn as string));
      const reads = routeReads();
      await act(async () => latest.chat.notifyRunState(true));
      expect(routeReads()).toBeGreaterThan(reads);
    }
    const accept = (picks: Record<string, unknown>) =>
      act(async () => {
        latest.started.current = true;
        latest.key.current = KEY;
        latest.chat.consumePendingSessionSettings(picks, KEY);
      });

    it("keeps Arc's own model all the way when Arc was picked", async () => {
      await send({ runOn: "arc" });
      expect(latest.chat.effectiveModel).toBe(SOL_REF);
      // Accepted, with the chat's row not saved yet.
      await accept({ runOn: "arc" });
      expect(latest.chat.effectiveModel).toBe(SOL_REF);
      started = true;
      await act(async () => latest.chat.notifyRunState(false));
      expect(latest.chat.effectiveModel).toBe(SOL_REF);
    });

    it("names Arc's own model once the message is accepted, when the start went on to Arc by itself", async () => {
      await send({});
      expect(latest.chat.effectiveModel).toBe(OPUS);
      started = true;
      await accept({});
      expect(latest.chat.effectiveModel).toBe(SOL_REF);
      expect(chip()).toContain("GPT-6 Sol");
      expect(payPerUse()).not.toBeNull();
      // Settled by that answer: no later run asks for it again.
      const settled = routeReads();
      await act(async () => latest.chat.notifyRunState(false));
      await act(async () => latest.chat.notifyRunState(true));
      expect(routeReads()).toBe(settled);
    });

    it("names it by the end of the first run when the chat's row came after the message was accepted", async () => {
      await send({});
      await accept({});
      expect(latest.chat.effectiveModel).toBe(OPUS);
      started = true;
      await act(async () => latest.chat.notifyRunState(false));
      expect(latest.chat.effectiveModel).toBe(SOL_REF);
    });
  });
});

describe("Run on menu keeps its order while reloading", () => {
  type EligibleReply = { ok: boolean; payload?: unknown; error?: unknown };
  interface HeldRequest {
    entry: string | undefined;
    resolve: (reply: EligibleReply) => void;
  }

  const rowOrder = (dialog: HTMLElement) =>
    Array.from(dialog.querySelectorAll<HTMLElement>("[data-run-on-option]")).map((el) => el.dataset.runOnOption);

  const disabledMap = (dialog: HTMLElement) =>
    Object.fromEntries(
      Array.from(dialog.querySelectorAll<HTMLButtonElement>("[data-run-on-option]")).map((el) => [
        el.dataset.runOnOption!,
        el.disabled,
      ]),
    );

  const openRunOnMenu = async (dialog: HTMLElement) => {
    const toggle = await waitFor(() => {
      const btn = dialog.querySelector<HTMLButtonElement>("[data-run-on-toggle]");
      expect(btn).not.toBeNull();
      return btn!;
    });
    await act(async () => {
      fireEvent.click(toggle);
    });
  };

  const makePayload = (harnesses: Array<{ harness: string; eligible: boolean; code?: string; reason?: string }>) => ({
    ok: true,
    payload: {
      pool: { id: "default", name: "Default Pool" },
      harnesses,
    },
  });

  const ARC_MODEL_REFUSED = {
    harness: "arc",
    eligible: false,
    code: "harness_model_wire_unsupported",
    reason: "Arc cannot run this model.",
  };
  const CLAUDE_MODEL_REFUSED = {
    harness: "claude",
    eligible: false,
    code: "harness_model_wire_unsupported",
    reason: "Claude Code cannot run this model.",
  };

  it.each(["with-model-first", "without-model-first"] as const)(
    "keeps row order and disables harness rows throughout a catalogue reload (%s)",
    async (arrivalOrder) => {
      let holdNext = false;
      const held: HeldRequest[] = [];
      const withModelReply = () =>
        makePayload([
          ARC_MODEL_REFUSED,
          { harness: "antigravity", eligible: true },
          CLAUDE_MODEL_REFUSED,
          { harness: "codex", eligible: true },
        ]);
      const withoutModelReply = () =>
        makePayload([
          { harness: "arc", eligible: true },
          { harness: "antigravity", eligible: true },
          { harness: "claude", eligible: true },
          { harness: "codex", eligible: true },
        ]);

      setGatewayResponder(async (params) => {
        const entry = typeof params?.entry === "string" ? params.entry : undefined;
        if (holdNext) {
          return await new Promise<EligibleReply>((resolve) => {
            held.push({ entry, resolve });
          });
        }
        return entry ? withModelReply() : withoutModelReply();
      });

      renderNewChatPicker("assistant");
      const dialog = await openPicker();
      await openRunOnMenu(dialog);

      await waitFor(() => {
        expect(rowOrder(dialog)).toEqual(["auto", "arc", "antigravity", "claude", "codex"]);
        expect(disabledMap(dialog)).toEqual({
          auto: false,
          arc: false,
          antigravity: false,
          claude: false,
          codex: false,
        });
      });

      // Hold both answers and move the model catalogue revision while the menu stays open.
      holdNext = true;
      await act(async () => {
        markModelCatalogChanged();
      });

      await waitFor(() => {
        expect(held.some((r) => r.entry !== undefined)).toBe(true);
        expect(held.some((r) => r.entry === undefined)).toBe(true);
      });

      // While both are in flight: same order, every harness row disabled.
      expect(rowOrder(dialog)).toEqual(["auto", "arc", "antigravity", "claude", "codex"]);
      expect(disabledMap(dialog)).toEqual({
        auto: false,
        arc: true,
        antigravity: true,
        claude: true,
        codex: true,
      });

      const withModelReq = held.find((r) => r.entry !== undefined)!;
      const withoutModelReq = held.find((r) => r.entry === undefined)!;

      // Resolve the first of the two answers.
      await act(async () => {
        if (arrivalOrder === "with-model-first") {
          withModelReq.resolve(withModelReply());
        } else {
          withoutModelReq.resolve(withoutModelReply());
        }
      });

      // Still waiting for the other answer: order MUST NOT change and harness rows MUST remain disabled.
      expect(rowOrder(dialog)).toEqual(["auto", "arc", "antigravity", "claude", "codex"]);
      expect(disabledMap(dialog)).toEqual({
        auto: false,
        arc: true,
        antigravity: true,
        claude: true,
        codex: true,
      });

      // Resolve the second answer -> order stays the same and rows become pressable again.
      await act(async () => {
        if (arrivalOrder === "with-model-first") {
          withoutModelReq.resolve(withoutModelReply());
        } else {
          withModelReq.resolve(withModelReply());
        }
      });

      await waitFor(() => {
        expect(disabledMap(dialog)).toEqual({
          auto: false,
          arc: false,
          antigravity: false,
          claude: false,
          codex: false,
        });
      });
      expect(rowOrder(dialog)).toEqual(["auto", "arc", "antigravity", "claude", "codex"]);
    },
  );

  it.each(["with-model-first", "without-model-first"] as const)(
    "changes rows once after both answers arrive when eligibility really changes, never making a refused row pressable (%s)",
    async (arrivalOrder) => {
      const ARC_POOL_REFUSED = {
        harness: "arc",
        eligible: false,
        code: "pool_harness_not_allowed",
        reason: "Arc is not allowed in this pool.",
      };
      let holdNext = false;
      const held: HeldRequest[] = [];

      setGatewayResponder(async (params) => {
        const entry = typeof params?.entry === "string" ? params.entry : undefined;
        if (holdNext) {
          return await new Promise<EligibleReply>((resolve) => {
            held.push({ entry, resolve });
          });
        }
        return entry
          ? makePayload([
              ARC_MODEL_REFUSED,
              { harness: "antigravity", eligible: true },
              CLAUDE_MODEL_REFUSED,
              { harness: "codex", eligible: true },
            ])
          : makePayload([
              { harness: "arc", eligible: true },
              { harness: "antigravity", eligible: true },
              { harness: "claude", eligible: true },
              { harness: "codex", eligible: true },
            ]);
      });

      renderNewChatPicker("assistant");
      const dialog = await openPicker();
      await openRunOnMenu(dialog);

      await waitFor(() => {
        expect(rowOrder(dialog)).toEqual(["auto", "arc", "antigravity", "claude", "codex"]);
        expect(disabledMap(dialog).arc).toBe(false);
      });

      holdNext = true;
      await act(async () => {
        markModelCatalogChanged();
      });

      await waitFor(() => {
        expect(held.some((r) => r.entry !== undefined)).toBe(true);
        expect(held.some((r) => r.entry === undefined)).toBe(true);
      });

      const withModelReq = held.find((r) => r.entry !== undefined)!;
      const withoutModelReq = held.find((r) => r.entry === undefined)!;

      // In the new revision, Arc is refused everywhere while Claude remains refused only for the model.
      const nextWithModel = makePayload([
        ARC_POOL_REFUSED,
        { harness: "antigravity", eligible: true },
        CLAUDE_MODEL_REFUSED,
        { harness: "codex", eligible: true },
      ]);
      const nextWithoutModel = makePayload([
        ARC_POOL_REFUSED,
        { harness: "antigravity", eligible: true },
        { harness: "claude", eligible: true },
        { harness: "codex", eligible: true },
      ]);

      await act(async () => {
        if (arrivalOrder === "with-model-first") {
          withModelReq.resolve(nextWithModel);
        } else {
          withoutModelReq.resolve(nextWithoutModel);
        }
      });

      // After only one answer arrives: still in the old order, and every harness row is disabled.
      expect(rowOrder(dialog)).toEqual(["auto", "arc", "antigravity", "claude", "codex"]);
      expect(disabledMap(dialog)).toEqual({
        auto: false,
        arc: true,
        antigravity: true,
        claude: true,
        codex: true,
      });

      await act(async () => {
        if (arrivalOrder === "with-model-first") {
          withoutModelReq.resolve(nextWithoutModel);
        } else {
          withModelReq.resolve(nextWithModel);
        }
      });

      // After both arrive: rows update once; Arc moves to dimmed and stays disabled with its reason.
      await waitFor(() => {
        expect(rowOrder(dialog)).toEqual(["auto", "antigravity", "claude", "codex", "arc"]);
      });
      expect(disabledMap(dialog)).toEqual({
        auto: false,
        antigravity: false,
        claude: false,
        codex: false,
        arc: true,
      });
      expect(dialog.querySelector("[data-run-on-refusal-note]")?.textContent).toBe(ARC_POOL_REFUSED.reason);
    },
  );

  it("keeps row order and disables harness rows while reloading after only the highlighted model changes", async () => {
    const OPUS: ModelChoice = {
      ...fixtureModel("api-mini"),
      provider: "anthropic",
      id: "claude-opus-5-5",
      name: "Claude Opus 5.5",
      connected: true,
      effort: SPEC,
    } as ModelChoice;
    state.models = [SOL, OPUS];

    const held: HeldRequest[] = [];
    setGatewayResponder(async (params) => {
      const entry = typeof params?.entry === "string" ? params.entry : undefined;
      if (entry === "openai/gpt-6-sol") {
        // Initial model: all harnesses eligible, so NO_MODEL is not yet fetched.
        return makePayload([
          { harness: "arc", eligible: true },
          { harness: "antigravity", eligible: true },
          { harness: "claude", eligible: true },
          { harness: "codex", eligible: true },
        ]);
      }
      // Hold both the new model's answer and the follow-up NO_MODEL answer.
      return await new Promise<EligibleReply>((resolve) => {
        held.push({ entry, resolve });
      });
    });

    renderNewChatPicker("assistant");
    const dialog = await openPicker();
    await openRunOnMenu(dialog);

    await waitFor(() => {
      expect(rowOrder(dialog)).toEqual(["auto", "arc", "antigravity", "claude", "codex"]);
      expect(disabledMap(dialog).arc).toBe(false);
    });

    // Switch to Anthropic and highlight Claude Opus 5.5.
    await act(async () => {
      fireEvent.click(dialog.querySelector<HTMLButtonElement>('[data-provider="anthropic"]')!);
    });
    const opusRow = await waitFor(() =>
      dialog.querySelector<HTMLElement>('[data-model-row="anthropic/claude-opus-5-5"]')!,
    );
    await act(async () => {
      fireEvent.click(opusRow.querySelector<HTMLButtonElement>("[data-picker-item]")!);
    });

    await waitFor(() => expect(held.some((r) => r.entry === "anthropic/claude-opus-5-5")).toBe(true));

    // While the model answer is in flight: same order, harness rows disabled.
    expect(rowOrder(dialog)).toEqual(["auto", "arc", "antigravity", "claude", "codex"]);
    expect(disabledMap(dialog)).toEqual({
      auto: false,
      arc: true,
      antigravity: true,
      claude: true,
      codex: true,
    });

    // Resolve the model answer with Arc refused -> NO_MODEL is now asked and still in flight.
    await act(async () => {
      held
        .find((r) => r.entry === "anthropic/claude-opus-5-5")!
        .resolve(
          makePayload([
            ARC_MODEL_REFUSED,
            { harness: "antigravity", eligible: true },
            { harness: "claude", eligible: true },
            { harness: "codex", eligible: true },
          ]),
        );
    });

    await waitFor(() => expect(held.some((r) => r.entry === undefined)).toBe(true));

    // While NO_MODEL is still in flight: Arc must NOT drop to the bottom, and harness rows must remain disabled.
    expect(rowOrder(dialog)).toEqual(["auto", "arc", "antigravity", "claude", "codex"]);
    expect(disabledMap(dialog)).toEqual({
      auto: false,
      arc: true,
      antigravity: true,
      claude: true,
      codex: true,
    });

    // Resolve NO_MODEL -> Arc stays at the top with its model refusal reason, rows become enabled.
    await act(async () => {
      held
        .find((r) => r.entry === undefined)!
        .resolve(
          makePayload([
            { harness: "arc", eligible: true },
            { harness: "antigravity", eligible: true },
            { harness: "claude", eligible: true },
            { harness: "codex", eligible: true },
          ]),
        );
    });

    await waitFor(() => {
      expect(disabledMap(dialog)).toEqual({
        auto: false,
        arc: false,
        antigravity: false,
        claude: false,
        codex: false,
      });
    });
    expect(rowOrder(dialog)).toEqual(["auto", "arc", "antigravity", "claude", "codex"]);
    expect(
      dialog.querySelector('[data-run-on-option="arc"] [data-run-on-model-refusal]')?.textContent,
    ).toBe(ARC_MODEL_REFUSED.reason);
  });

  it("starts from the new answers when the Run on menu is opened afresh during a reload", async () => {
    let holdNext = false;
    const held: HeldRequest[] = [];
    const initialReply = makePayload([
      ARC_MODEL_REFUSED,
      { harness: "antigravity", eligible: true },
      { harness: "claude", eligible: true },
      { harness: "codex", eligible: true },
    ]);
    const withoutModelReply = makePayload([
      { harness: "arc", eligible: true },
      { harness: "antigravity", eligible: true },
      { harness: "claude", eligible: true },
      { harness: "codex", eligible: true },
    ]);

    setGatewayResponder(async (params) => {
      const entry = typeof params?.entry === "string" ? params.entry : undefined;
      if (holdNext) {
        return await new Promise<EligibleReply>((resolve) => {
          held.push({ entry, resolve });
        });
      }
      return entry ? initialReply : withoutModelReply;
    });

    renderNewChatPicker("assistant");
    const dialog = await openPicker();
    await openRunOnMenu(dialog);
    await waitFor(() => expect(rowOrder(dialog)).toEqual(["auto", "arc", "antigravity", "claude", "codex"]));

    // Close the Run on menu, bump the catalogue revision while holding the new answers, then open afresh.
    await openRunOnMenu(dialog);
    expect(dialog.querySelector("[data-run-on-list]")).toBeNull();

    holdNext = true;
    await act(async () => {
      markModelCatalogChanged();
    });
    await openRunOnMenu(dialog);

    // Opened afresh while reloading: shows the loading line instead of stale rows.
    expect(dialog.querySelector("[data-run-on-loading]")).not.toBeNull();
    expect(rowOrder(dialog)).toEqual([]);

    await waitFor(() => {
      expect(held.some((r) => r.entry !== undefined)).toBe(true);
    });

    // Resolve with new eligibility: menu renders straight from the new answers.
    const nextHarnesses = [
      { harness: "arc", eligible: true },
      { harness: "claude", eligible: true },
      { harness: "codex", eligible: true },
    ];
    await act(async () => {
      for (const req of held) req.resolve(makePayload(nextHarnesses));
    });

    await waitFor(() => {
      expect(rowOrder(dialog)).toEqual(["auto", "arc", "claude", "codex"]);
    });
    expect(disabledMap(dialog)).toEqual({ auto: false, arc: false, claude: false, codex: false });
  });

  it("keeps the closed Run on line's pool chip and label while reloading on a model change", async () => {
    const OPUS: ModelChoice = {
      ...fixtureModel("api-mini"),
      provider: "anthropic",
      id: "claude-opus-5-5",
      name: "Claude Opus 5.5",
      connected: true,
      effort: SPEC,
    } as ModelChoice;
    state.models = [SOL, OPUS];

    const held: HeldRequest[] = [];
    setGatewayResponder(async (params) => {
      const entry = typeof params?.entry === "string" ? params.entry : undefined;
      if (entry === "openai/gpt-6-sol") {
        return makePayload([
          { harness: "arc", eligible: true },
          { harness: "claude", eligible: true },
          { harness: "codex", eligible: true },
        ]);
      }
      return await new Promise<EligibleReply>((resolve) => {
        held.push({ entry, resolve });
      });
    });

    renderNewChatPicker("assistant");
    const dialog = await openPicker();
    const toggle = await waitFor(() => {
      const btn = dialog.querySelector<HTMLButtonElement>("[data-run-on-toggle]");
      expect(btn).not.toBeNull();
      expect(btn!.textContent).toContain("Default Pool");
      return btn!;
    });

    // Menu stays closed.
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.textContent).toContain("Auto");
    expect(toggle.textContent).toContain("Default Pool");

    // Highlight another model while keeping the Run on menu closed.
    await act(async () => {
      fireEvent.click(dialog.querySelector<HTMLButtonElement>('[data-provider="anthropic"]')!);
    });
    const opusRow = await waitFor(() =>
      dialog.querySelector<HTMLElement>('[data-model-row="anthropic/claude-opus-5-5"]')!,
    );
    await act(async () => {
      fireEvent.click(opusRow.querySelector<HTMLButtonElement>("[data-picker-item]")!);
    });

    await waitFor(() => expect(held.some((r) => r.entry === "anthropic/claude-opus-5-5")).toBe(true));

    // While reloading with the menu closed: pool chip and label stay visible alongside "Checking…".
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.textContent).toContain("Auto");
    expect(toggle.textContent).toContain("Default Pool");
    expect(toggle.textContent).toContain("Checking…");

    // Resolve reload -> pool chip and label remain, "Checking…" clears.
    await act(async () => {
      held
        .find((r) => r.entry === "anthropic/claude-opus-5-5")!
        .resolve(
          makePayload([
            { harness: "arc", eligible: true },
            { harness: "claude", eligible: true },
            { harness: "codex", eligible: true },
          ]),
        );
    });

    await waitFor(() => {
      expect(toggle.textContent).not.toContain("Checking…");
    });
    expect(toggle.textContent).toContain("Auto");
    expect(toggle.textContent).toContain("Default Pool");
  });
});
