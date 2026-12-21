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
  useConnectedModels: () => ({
    models: state.models,
    allModels: state.models,
    providers: state.providers,
    loading: false,
    error: null,
  }),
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

function renderNewChatPicker(agentId = "main") {
  return render(
    <MemoryRouter>
      <ChatModelProvider agentId={agentId}>
        <Probe />
        <div data-composer-model-controls>
          <ModelEffortPicker />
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
  state.mobile = false;
  state.purposes = null;
  state.project = null;
  state.gateway.status = "connected";
});

afterEach(cleanup);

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
                harnessSignInRefs: ["google-antigravity:node-host.example.com-wsl:d1-1p"],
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
                machine: "host.example.com-wsl",
                nodeId: "node-host.example.com-wsl",
                home: "d1-1p",
                profileId: "google-antigravity:node-host.example.com-wsl:d1-1p",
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
    expect(agyRow.textContent).toContain("host.example.com-wsl · D1 1p");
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
                harnessSignInRefs: ["google-antigravity:node-host.example.com-wsl:d1-1p"],
                harnessSignIns: [
                  {
                    profileId: "google-antigravity:node-host.example.com-wsl:d1-1p",
                    nodeId: "node-host.example.com-wsl",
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
                machine: "host.example.com-wsl",
                nodeId: "node-host.example.com-wsl",
                home: "d1-1p",
                profileId: "google-antigravity:node-host.example.com-wsl:d1-1p",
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
    expect(agyRow.textContent).not.toContain("host.example.com-wsl");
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
});
