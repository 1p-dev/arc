/** @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GatewayClient } from "@/gateway/client";
import { GatewayRequestError } from "@/gateway/requestError";
import { clearUiPrefsCache } from "@/gateway/uiPrefsCache";
import {
  resetUpdatesStoreForTests,
  UPDATES_APPLY_MODELS_METHOD,
  UPDATES_APPLY_MODELS_TIMEOUT_MS,
  UPDATES_CHECK_NOW_METHOD,
  UPDATES_CHECK_NOW_TIMEOUT_MS,
  UPDATES_PREVIEW_MODELS_METHOD,
  UPDATES_PREVIEW_MODELS_TIMEOUT_MS,
  UPDATES_SET_POLICY_METHOD,
  UPDATES_STATUS_CHANGED_EVENT,
  UPDATES_STATUS_METHOD,
  type ModelsPreviewResult,
  type UpdatesStatusSnapshot,
} from "@/gateway/updatesApi";
import { clearPromptCaptureCache } from "@/hooks/usePromptCaptureEnabled";

const state = vi.hoisted(() => ({
  request: vi.fn(),
  features: null as { methods: string[]; events: string[] } | null,
  connectionStatus: "connected" as string,
  eventSubs: new Map<string, Set<(payload: unknown) => void>>(),
  statusSubs: new Set<(status: string, error?: string) => void>(),
  toastSuccess: vi.fn(),
}));

const gateway = vi.hoisted(() => ({
  get features() {
    return state.features;
  },
  request: (method: string, params?: Record<string, unknown>, opts?: { timeoutMs?: number }) =>
    state.request(method, params, opts),
  on(event: string, handler: (payload: unknown) => void) {
    let set = state.eventSubs.get(event);
    if (!set) {
      set = new Set();
      state.eventSubs.set(event, set);
    }
    set.add(handler);
    return () => set!.delete(handler);
  },
  onStatus(handler: (status: string, error?: string) => void) {
    state.statusSubs.add(handler);
    return () => state.statusSubs.delete(handler);
  },
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => gateway,
  useGatewayStatus: () => ({ status: state.connectionStatus, error: null }),
  useServerInfo: () => ({ version: "4.1.1", host: "self-host", connId: "c1" }),
  useFeatures: () => state.features,
}));
vi.mock("@/monitors/hooks", () => ({ useAgentList: () => [{ id: "main" }] }));
vi.mock("@/site-assist/SiteAssistContext", () => ({ useAssistDefinition: vi.fn() }));
vi.mock("@/site-assist/AssistPrompt", () => ({ AssistExplainButton: () => null }));
vi.mock("sonner", () => ({
  toast: {
    success: (...args: unknown[]) => state.toastSuccess(...args),
    error: vi.fn(),
  },
}));

import { DevModeProvider } from "@/contexts/DevModeContext";
import AdminRuntime from "@/pages/admin/AdminRuntime";

const ALL_METHODS = [
  UPDATES_STATUS_METHOD,
  UPDATES_SET_POLICY_METHOD,
  UPDATES_CHECK_NOW_METHOD,
  UPDATES_PREVIEW_MODELS_METHOD,
  UPDATES_APPLY_MODELS_METHOD,
];

function makeStatus(overrides: Partial<UpdatesStatusSnapshot> = {}): UpdatesStatusSnapshot {
  return {
    installKind: "compose",
    isHosted: false,
    currentArcVersion: "4.1.1",
    currentModelsDate: "2026-12-14T10:00:00Z",
    currentModelsSource: "bundled",
    currentModelsRevision: 242,
    policy: {
      arc: "notify",
      models: "notify",
      configuredArc: "notify",
      configuredModels: "notify",
      choiceSetAt: "2026-12-25T10:00:00Z",
      modelsLockedByEnv: false,
      pollingEnabled: true,
    },
    needsChoice: false,
    showChoiceNotice: false,
    choicePromptDismissedCount: 0,
    choicePromptHiddenUntil: null,
    checking: false,
    applyingModels: false,
    lastCheckedAt: "2026-12-25T11:56:00Z",
    lastError: null,
    lastErrorKind: null,
    pendingArc: null,
    pendingModels: null,
    helper: {
      installed: false,
      status: "not_installed",
      lastRunAt: null,
      rollback: null,
    },
    ...overrides,
  };
}

function setupGateway(
  updatesStatus: UpdatesStatusSnapshot | null,
  extra?: (method: string, params?: Record<string, unknown>) => Promise<unknown> | undefined,
) {
  state.request.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
    if (extra) {
      const handled = await extra(method, params);
      if (handled !== undefined) return handled;
    }
    if (method === "platform.versions") return { ok: true, payload: { gateway: "4.1.1", fold: "0.6.4", search: "4.1.1" } };
    if (method === "job.ping") {
      return {
        ok: true,
        payload: { ok: true, jobCount: 0, build: { commit: "abc1234567", builtAt: "2026-12-24T12:00:00Z" } },
      };
    }
    if (method === "observe.enabled") return { ok: true, payload: { enabled: false } };
    if (method === "config.get") return { ok: true, payload: { hash: "h1", config: {} } };
    if (method === UPDATES_STATUS_METHOD && updatesStatus) {
      return { ok: true, payload: updatesStatus };
    }
    return { ok: true, payload: {} };
  });
}

function renderRuntime(initialEntry = "/admin/gateway") {
  return render(
    <MemoryRouter initialEntries={[initialEntry]}>
      <DevModeProvider>
        <AdminRuntime />
      </DevModeProvider>
    </MemoryRouter>,
  );
}

async function findUpdatesSection(mode: "self-hosted" | "hosted" = "self-hosted") {
  return await waitFor(() => {
    const section = screen.getByRole("region", { name: "Updates" });
    expect(section).toHaveAttribute("data-runtime-updates", mode);
    return section;
  });
}

let fetchSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  resetUpdatesStoreForTests(gateway as unknown as GatewayClient);
  clearUiPrefsCache(gateway as unknown as GatewayClient);
  state.request.mockReset();
  state.features = { methods: ALL_METHODS, events: [UPDATES_STATUS_CHANGED_EVENT] };
  state.connectionStatus = "connected";
  state.eventSubs.clear();
  state.statusSubs.clear();
  state.toastSuccess.mockReset();
  clearPromptCaptureCache();
  document.cookie = "aa-dev-mode=0; path=/";
  localStorage.clear();
  fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("page must never fetch externally"));
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("Admin › Runtime › Updates", () => {
  it("stays silent and keeps the 5 original sections on an older runtime without updates.status", async () => {
    state.features = { methods: ["status"], events: [] };
    setupGateway(null);
    renderRuntime();

    await waitFor(() => expect(screen.getByText("v0.6.4")).toBeTruthy());
    expect(screen.queryByRole("heading", { level: 2, name: "Updates" })).toBeNull();
    expect(screen.getByText(/and what you can do to it\./)).toBeTruthy();
    expect(state.request).not.toHaveBeenCalledWith(UPDATES_STATUS_METHOD, expect.anything());
  });

  it("renders only the one read-only row on hosted installations with no Check now, no Model list row, and original page subtitle", async () => {
    setupGateway(
      makeStatus({
        isHosted: true,
        policy: { ...makeStatus().policy, arc: "platform", models: "auto", pollingEnabled: true },
      }),
    );
    renderRuntime();

    const section = await findUpdatesSection("hosted");
    expect(screen.getByText(/and what you can do to it\./)).toBeTruthy();
    expect(within(section).getByText("New versions of Arc")).toBeTruthy();
    expect(within(section).getByText("Managed by your hosting platform.")).toBeTruthy();
    expect(within(section).getByText("Managed by platform")).toBeTruthy();
    expect(within(section).queryByRole("button", { name: /Check now/i })).toBeNull();
    expect(within(section).queryByText("Model list")).toBeNull();
    expect(within(section).queryByText(/updates\.1p\.dev/)).toBeNull();
  });

  it("shows Not chosen yet with Automatic selected on disabled Model list, Off when env-locked, and error notices before a choice", async () => {
    const unasked = makeStatus({
      needsChoice: true,
      showChoiceNotice: false,
      choicePromptDismissedCount: 1,
      policy: {
        arc: "off",
        models: "auto",
        configuredArc: null,
        configuredModels: null,
        choiceSetAt: null,
        modelsLockedByEnv: false,
        pollingEnabled: true,
      },
      lastCheckedAt: null,
    });
    setupGateway(unasked);
    const view = renderRuntime();

    const section = await findUpdatesSection();
    expect(screen.getByText(/and how updates are handled\./)).toBeTruthy();
    expect(within(section).getByText("Not chosen yet. New versions and notices wait until you choose.")).toBeTruthy();
    expect(within(section).getByText("Not chosen yet")).toBeTruthy();
    expect(
      within(section).getByText(
        "New versions and notices from 1p wait until you choose. Closing the home notice with × hides it for a week and brings it back once. It doesn't turn anything off.",
      ),
    ).toBeTruthy();
    expect(within(section).queryByRole("button", { name: /Check now/i })).toBeNull();
    expect(within(section).getByRole("button", { name: "Choose settings" })).toBeEnabled();

    // Arc segmented control is disabled with nothing selected; Model list is disabled with Automatic selected.
    const arcRow = section.querySelector("[data-runtime-updates-arc]") as HTMLElement;
    for (const radio of within(arcRow).getAllByRole("radio")) {
      expect(radio).toBeDisabled();
      expect(radio).toHaveAttribute("aria-checked", "false");
    }
    const modelsRow = section.querySelector("[data-runtime-updates-models]") as HTMLElement;
    for (const radio of within(modelsRow).getAllByRole("radio")) {
      expect(radio).toBeDisabled();
    }
    expect(within(modelsRow).getByRole("radio", { name: "Automatic" })).toHaveAttribute("aria-checked", "true");
    expect(within(modelsRow).getByRole("radio", { name: "Tell me first" })).toHaveAttribute("aria-checked", "false");
    expect(within(modelsRow).getByRole("radio", { name: "Off" })).toHaveAttribute("aria-checked", "false");

    // Arc row omits the second sentence while unasked; Model list row shows the live automatic help line.
    expect(within(section).getByText("Currently running v4.1.1.")).toBeTruthy();
    expect(
      within(modelsRow).getByText(
        "Using the 14 Dec 2026 model list (shipped with Arc). New lists are applied automatically, with no restart.",
      ),
    ).toBeTruthy();

    // Both error notices show before a choice too (with no dead Try again button while unasked).
    act(() => {
      for (const h of state.eventSubs.get(UPDATES_STATUS_CHANGED_EVENT) ?? []) {
        h({ status: { ...unasked, lastError: "fetch failed", lastErrorKind: "network" } });
      }
    });
    expect(within(section).getByText("Could not reach updates.1p.dev")).toBeTruthy();
    expect(within(section).queryByRole("button", { name: "Try again" })).toBeNull();

    act(() => {
      for (const h of state.eventSubs.get(UPDATES_STATUS_CHANGED_EVENT) ?? []) {
        h({ status: { ...unasked, lastError: "bad sig", lastErrorKind: "signature" } });
      }
    });
    expect(within(section).getByText("Update file failed its checks and was ignored")).toBeTruthy();

    // Environment switch takes precedence before a choice: Model list shows Off selected and env help text.
    act(() => {
      for (const h of state.eventSubs.get(UPDATES_STATUS_CHANGED_EVENT) ?? []) {
        h({
          status: {
            ...unasked,
            policy: { ...unasked.policy, models: "off", modelsLockedByEnv: true, pollingEnabled: false },
          },
        });
      }
    });
    expect(within(modelsRow).getByRole("radio", { name: "Off" })).toHaveAttribute("aria-checked", "true");
    expect(within(modelsRow).getByRole("radio", { name: "Automatic" })).toHaveAttribute("aria-checked", "false");
    expect(
      within(modelsRow).getByText(/Turned off by PLAYER_ONE_MODEL_CATALOGUE_REFRESH=off in this installation's environment\./),
    ).toBeTruthy();

    // Placed directly under Versions and before Restart and caches.
    const headings = screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent);
    expect(headings).toEqual(["Connection", "Versions", "Updates", "Restart and caches", "Turns", "Advanced"]);
    view.unmount();
  });

  it("shows Up to date only when known for both, and shows Checks are off when both are off", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(new Date("2026-12-25T12:00:00Z"));

    setupGateway(makeStatus());
    const first = renderRuntime();
    const section = await findUpdatesSection();
    expect(
      within(section).getByText("Up to date (Arc v4.1.1, model list 14 Dec 2026) · Last checked 4 minutes ago."),
    ).toBeTruthy();
    first.unmount();

    resetUpdatesStoreForTests(gateway as unknown as GatewayClient);
    setupGateway(
      makeStatus({
        policy: {
          arc: "off",
          models: "off",
          configuredArc: "off",
          configuredModels: "off",
          choiceSetAt: "2026-12-25T10:00:00Z",
          modelsLockedByEnv: false,
          pollingEnabled: false,
        },
        lastCheckedAt: null,
      }),
    );
    renderRuntime();
    const offSection = await findUpdatesSection();
    expect(within(offSection).getByText("Checks are off. Press Check now to check once.")).toBeTruthy();
    expect(
      within(offSection).getByText("Currently running v4.1.1. No checks for new versions, and no notices from 1p."),
    ).toBeTruthy();
    expect(
      within(offSection).getByText("Using the 14 Dec 2026 model list (shipped with Arc). New lists aren't checked for."),
    ).toBeTruthy();
  });

  it("shows pending Arc and model list cards without calling previewModels, and has zero Phase 2 controls or long dashes", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(new Date("2026-12-25T12:00:00Z"));

    setupGateway(
      makeStatus({
        pendingArc: {
          version: "4.1.2",
          releasedAt: "2026-12-24",
          summary: "Signed updates and faster boot.",
          releaseNotesUrl: "https://github.com/1p-dev/arc/releases/tag/v4.1.2",
          minDockerEngine: "26.0.0",
          minDockerCompose: "2.26.0",
          requiresManualUpgrade: false,
          manualReason: null,
          url: "https://updates.1p.dev/arc/4.1.2.0123456789abcdef.json",
          sha256: "a".repeat(64),
        },
        pendingModels: {
          revision: 244,
          publishedAt: "2026-12-24T11:32:40Z",
          url: "https://models.1p.dev/models/index.json",
          sha256: "b".repeat(64),
          summary: "4 models added, 1 retired",
        },
      }),
    );
    renderRuntime();

    const section = await findUpdatesSection();
    expect(within(section).getByText("Arc 4.1.2 is available")).toBeTruthy();
    expect(within(section).getByText("cd ~/arc && ./upgrade.sh v4.1.2")).toBeTruthy();
    expect(within(section).getByText(/on the machine hosting Arc\./)).toBeTruthy();
    expect(within(section).getByText("Model list from 24 Dec 2026 is ready")).toBeTruthy();
    expect(within(section).getByText("4 models added, 1 retired.")).toBeTruthy();

    // Forbidden copy checks.
    expect(section.textContent).not.toContain("No provider files downloaded yet");
    expect(section.textContent).not.toContain("\u2014");
    expect(section.textContent).not.toContain("Back up");
    expect(section.textContent).not.toContain("Host updater");
    expect(section.textContent).not.toContain("242");
    expect(section.textContent).not.toContain("244");
    expect(state.request).not.toHaveBeenCalledWith(UPDATES_PREVIEW_MODELS_METHOD, expect.anything());

    // Phase 1 Arc segmented control has only 2 options (no Automatic).
    const arcRow = section.querySelector("[data-runtime-updates-arc]") as HTMLElement;
    expect(within(arcRow).getAllByRole("radio")).toHaveLength(2);
    expect(within(arcRow).queryByRole("radio", { name: "Automatic" })).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("updates policy on segmented click, and never looks saved when updates.setPolicy is refused", async () => {
    const current = makeStatus();
    let refuse = true;
    setupGateway(current, async (method, params) => {
      if (method === UPDATES_SET_POLICY_METHOD) {
        if (refuse) {
          return { ok: false, error: { code: "INVALID_REQUEST", message: "refused", details: { code: "owner_only" } } };
        }
        return {
          ok: true,
          payload: {
            status: makeStatus({
              policy: { ...current.policy, models: (params?.models as "auto" | "notify" | "off") ?? "notify" },
            }),
          },
        };
      }
      return undefined;
    });

    renderRuntime();
    const section = await findUpdatesSection();
    const modelsRow = section.querySelector("[data-runtime-updates-models]") as HTMLElement;
    const autoBtn = within(modelsRow).getByRole("radio", { name: "Automatic" });
    const notifyBtn = within(modelsRow).getByRole("radio", { name: "Tell me first" });
    expect(notifyBtn).toHaveAttribute("aria-checked", "true");

    // Refused write -> alert shown, selection stays on Tell me first.
    fireEvent.click(autoBtn);
    const alert = await within(section).findByRole("alert");
    expect(alert.textContent).toContain("Your choice was not saved.");
    expect(notifyBtn).toHaveAttribute("aria-checked", "true");
    expect(autoBtn).toHaveAttribute("aria-checked", "false");

    // Successful write -> selection moves to Automatic and help text updates.
    refuse = false;
    fireEvent.click(autoBtn);
    await waitFor(() => expect(autoBtn).toHaveAttribute("aria-checked", "true"));
    expect(within(modelsRow).getByText(/New lists are applied automatically, with no restart\./)).toBeTruthy();
  });

  it("shows offline notice with Try again (omitting scheduled-retry text when polling is off) and signature/invalid notices", async () => {
    const offlinePolling = makeStatus({
      lastError: "fetch failed",
      lastErrorKind: "network",
      policy: { ...makeStatus().policy, pollingEnabled: true },
    });
    setupGateway(offlinePolling, async (method) => {
      if (method === UPDATES_CHECK_NOW_METHOD) {
        return { ok: true, payload: { status: makeStatus() } };
      }
      return undefined;
    });

    const view = renderRuntime();
    const section = await findUpdatesSection();
    expect(within(section).getByText("Could not reach updates.1p.dev")).toBeTruthy();
    expect(
      within(section).getByText(
        "Keeping Arc v4.1.1 and the 14 Dec 2026 model list. The next scheduled check will try again automatically.",
      ),
    ).toBeTruthy();

    fireEvent.click(within(section).getByRole("button", { name: "Try again" }));
    await waitFor(() =>
      expect(state.request).toHaveBeenCalledWith(
        UPDATES_CHECK_NOW_METHOD,
        {},
        { timeoutMs: UPDATES_CHECK_NOW_TIMEOUT_MS },
      ),
    );
    await waitFor(() => expect(within(section).queryByText("Could not reach updates.1p.dev")).toBeNull());

    // Push offline error with pollingEnabled: false -> omits scheduled-retry sentence.
    act(() => {
      for (const h of state.eventSubs.get(UPDATES_STATUS_CHANGED_EVENT) ?? []) {
        h({
          status: makeStatus({
            lastError: "fetch failed",
            lastErrorKind: "network",
            policy: { ...makeStatus().policy, arc: "off", models: "off", pollingEnabled: false },
          }),
        });
      }
    });
    expect(within(section).getByText("Keeping Arc v4.1.1 and the 14 Dec 2026 model list.")).toBeTruthy();
    expect(within(section).queryByText(/next scheduled check/)).toBeNull();

    // Signature and invalid errors render the exact unified refusal copy.
    for (const kind of ["signature", "invalid"] as const) {
      act(() => {
        for (const h of state.eventSubs.get(UPDATES_STATUS_CHANGED_EVENT) ?? []) {
          h({ status: makeStatus({ lastError: "bad", lastErrorKind: kind }) });
        }
      });
      expect(within(section).getByText("Update file failed its checks and was ignored")).toBeTruthy();
      expect(within(section).getByText("What was downloaded couldn't be verified. Nothing was changed.")).toBeTruthy();
    }
    view.unmount();
  });

  it("locks the Model list row when PLAYER_ONE_MODEL_CATALOGUE_REFRESH=off is set", async () => {
    setupGateway(
      makeStatus({
        policy: { ...makeStatus().policy, models: "off", modelsLockedByEnv: true },
        pendingModels: {
          revision: 244,
          publishedAt: "2026-12-24T11:32:40Z",
          url: "https://models.1p.dev/models/index.json",
          sha256: "b".repeat(64),
          summary: "4 models added",
        },
      }),
    );
    renderRuntime();
    const section = await findUpdatesSection();
    const modelsRow = section.querySelector("[data-runtime-updates-models]") as HTMLElement;
    expect(
      within(modelsRow).getByText(/Turned off by PLAYER_ONE_MODEL_CATALOGUE_REFRESH=off in this installation's environment\./),
    ).toBeTruthy();
    for (const radio of within(modelsRow).getAllByRole("radio")) {
      expect(radio).toBeDisabled();
    }
    expect(within(modelsRow).queryByText(/Review & apply/)).toBeNull();
  });

  it("shows Checking… after 300 ms on a slow Check now and disables controls when disconnected", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let resolveCheck: ((value: unknown) => void) | null = null;
    const status = makeStatus();
    setupGateway(status, (method) => {
      if (method === UPDATES_CHECK_NOW_METHOD) {
        return new Promise((resolve) => {
          resolveCheck = resolve;
        });
      }
      return undefined;
    });

    renderRuntime();
    const section = await findUpdatesSection();
    const checkBtn = within(section).getByRole("button", { name: "Check now" });
    fireEvent.click(checkBtn);
    expect(within(section).queryByText("Checking…")).toBeNull();
    await act(async () => {
      vi.advanceTimersByTime(350);
    });
    expect(within(section).getByRole("button", { name: "Checking…" })).toBeDisabled();
    await act(async () => {
      resolveCheck?.({ ok: true, payload: { status } });
    });
    await waitFor(() => expect(within(section).getByRole("button", { name: "Check now" })).toBeEnabled());

    // Simulate dropped connection during a Check now click.
    setupGateway(status, (method) => {
      if (method === UPDATES_CHECK_NOW_METHOD) {
        return Promise.reject(new GatewayRequestError("Disconnected", "connection_lost"));
      }
      return undefined;
    });
    fireEvent.click(within(section).getByRole("button", { name: "Check now" }));
    const alert = await within(section).findByRole("alert");
    expect(alert.textContent).toContain("No answer from Arc. Try again in a moment.");
  });

  it("keeps the Updates section mounted during a reconnect with null features and hides it only when the new runtime omits updates.status", async () => {
    const status = makeStatus();
    setupGateway(status);

    const view = renderRuntime();
    const section = await findUpdatesSection();
    expect(within(section).getByText("New versions of Arc")).toBeTruthy();

    // forceReconnectNow sets features to null while status is connecting.
    state.features = null;
    state.connectionStatus = "connecting";
    view.rerender(
      <MemoryRouter>
        <DevModeProvider>
          <AdminRuntime />
        </DevModeProvider>
      </MemoryRouter>,
    );

    const stillVisible = screen.getByRole("region", { name: "Updates" });
    expect(within(stillVisible).getByText("New versions of Arc")).toBeTruthy();
    expect(within(stillVisible).getByRole("button", { name: "Check now" })).toBeDisabled();

    // New connection reports an older runtime without updates.status -> clears section and sends no updates.status RPC.
    const statusCallsBefore = state.request.mock.calls.filter(([m]) => m === UPDATES_STATUS_METHOD).length;
    state.features = { methods: ["status"], events: [] };
    state.connectionStatus = "connected";
    act(() => {
      for (const h of state.statusSubs) h("connected");
    });
    view.rerender(
      <MemoryRouter>
        <DevModeProvider>
          <AdminRuntime />
        </DevModeProvider>
      </MemoryRouter>,
    );

    await waitFor(() => expect(screen.queryByRole("region", { name: "Updates" })).toBeNull());
    const statusCallsAfter = state.request.mock.calls.filter(([m]) => m === UPDATES_STATUS_METHOD).length;
    expect(statusCallsAfter).toBe(statusCallsBefore);
  });

  it("hides 'Up to date' while checking is true and shows 'Could not read update status.' with Try again for unreadable status replies", async () => {
    let malformed = true;
    const checkingStatus = makeStatus({ checking: true });
    setupGateway(checkingStatus, async (method) => {
      if (method === UPDATES_STATUS_METHOD) {
        return { ok: true, payload: malformed ? { malformed: true } : checkingStatus };
      }
      return undefined;
    });

    renderRuntime();
    const section = await screen.findByRole("region", { name: "Updates" });
    const alert = await within(section).findByRole("alert");
    expect(alert.textContent).toContain("Could not read update status.");

    malformed = false;
    fireEvent.click(within(section).getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(within(section).getByText("New versions of Arc")).toBeTruthy());
    expect(within(section).queryByText(/Up to date/)).toBeNull();
    expect(within(section).getByText(/Checks signed files at/)).toBeTruthy();
  });

  it("shows ./upgrade.sh in Admin Runtime only for compose, and omits it for source and missing installKind", async () => {
    const pendingArc = {
      version: "4.1.2",
      releasedAt: "2026-12-24",
      summary: "Bug fixes and performance improvements.",
      releaseNotesUrl: "https://github.com/1p-dev/arc/releases/tag/v4.1.2",
      minDockerEngine: "26.0.0",
      minDockerCompose: "2.26.0",
      requiresManualUpgrade: false,
      manualReason: null,
      url: "https://updates.1p.dev/arc/4.1.2.a1b2c3d4e5f60718.json",
      sha256: "a".repeat(64),
    };

    for (const kind of ["compose", "source", "missing"] as const) {
      cleanup();
      resetUpdatesStoreForTests(gateway as unknown as GatewayClient);
      state.request.mockReset();
      state.features = { methods: ALL_METHODS, events: [UPDATES_STATUS_CHANGED_EVENT] };
      state.connectionStatus = "connected";

      const base = makeStatus({
        installKind: kind === "missing" ? null : kind,
        pendingArc,
      });
      const wirePayload: Record<string, unknown> = { ...base };
      if (kind === "missing") delete wirePayload.installKind;

      setupGateway(null, async (method) => {
        if (method === UPDATES_STATUS_METHOD) return { ok: true, payload: wirePayload };
        return undefined;
      });

      const view = renderRuntime();
      const section = await findUpdatesSection();
      const arcRow = section.querySelector("[data-runtime-updates-arc]") as HTMLElement;

      if (kind === "compose") {
        expect(
          within(arcRow).getByText(
            "Currently running v4.1.1. Checks for newer signed releases and notices from 1p, and shows the upgrade command.",
          ),
        ).toBeTruthy();
        expect(within(arcRow).getByText("cd ~/arc && ./upgrade.sh v4.1.2")).toBeTruthy();
      } else {
        expect(
          within(arcRow).getByText("Currently running v4.1.1. Checks for newer signed releases and notices from 1p."),
        ).toBeTruthy();
        expect(
          within(arcRow).getByText(
            "A newer signed release is available. Update this installation the way you installed it.",
          ),
        ).toBeTruthy();
        expect(arcRow.textContent).not.toContain("./upgrade.sh");
      }

      fireEvent.click(within(arcRow).getByRole("button", { name: "How to update" }));
      const dialog = await screen.findByRole("dialog");
      if (kind === "compose") {
        expect(within(dialog).getByText("cd ~/arc && ./upgrade.sh v4.1.2")).toBeTruthy();
      } else {
        expect(within(dialog).getByText("Update this installation the way you installed it.")).toBeTruthy();
        expect(within(dialog).getByText("Back up your Arc before you update.")).toBeTruthy();
        expect(dialog.textContent).not.toContain("./upgrade.sh");
      }
      view.unmount();
    }
  });

  it("lists both updates.1p.dev and models.1p.dev under Updates, and only updates.1p.dev when the model list is off or locked", async () => {
    // Models enabled (pending update so header uses the feed line): names both hosts.
    const withModels = makeStatus({
      pendingArc: {
        version: "4.1.2",
        releasedAt: "2026-12-24",
        summary: "Fixes.",
        releaseNotesUrl: null,
        minDockerEngine: null,
        minDockerCompose: null,
        requiresManualUpgrade: false,
        manualReason: null,
        url: "https://updates.1p.dev/arc/4.1.2.json",
        sha256: "a".repeat(64),
      },
    });
    setupGateway(withModels);
    const v1 = renderRuntime();
    await waitFor(() =>
      expect(screen.getByTestId("runtime-updates-header").textContent).toContain(
        "Checks signed files at updates.1p.dev and models.1p.dev · Last checked ",
      ),
    );
    expect(screen.getByTestId("runtime-updates-header").textContent).not.toContain("latest.json");
    v1.unmount();

    // Model list Off: names only updates.1p.dev.
    resetUpdatesStoreForTests(gateway as unknown as GatewayClient);
    state.request.mockReset();
    setupGateway(
      makeStatus({
        policy: { ...makeStatus().policy, models: "off", configuredModels: "off" },
      }),
    );
    const v2 = renderRuntime();
    await waitFor(() =>
      expect(screen.getByTestId("runtime-updates-header").textContent).toContain(
        "Checks signed files at updates.1p.dev · Last checked ",
      ),
    );
    expect(screen.getByTestId("runtime-updates-header").textContent).not.toContain("models.1p.dev");
    v2.unmount();

    // Model list locked by env: names only updates.1p.dev.
    resetUpdatesStoreForTests(gateway as unknown as GatewayClient);
    state.request.mockReset();
    setupGateway(
      makeStatus({
        policy: { ...makeStatus().policy, models: "off", modelsLockedByEnv: true },
      }),
    );
    renderRuntime();
    await waitFor(() =>
      expect(screen.getByTestId("runtime-updates-header").textContent).toContain(
        "Checks signed files at updates.1p.dev · Last checked ",
      ),
    );
    expect(screen.getByTestId("runtime-updates-header").textContent).not.toContain("models.1p.dev");
  });

  it("scrolls to #updates when opened at /admin/gateway#updates from an Inbox link", async () => {
    const scrollIntoView = vi.fn();
    const original = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = scrollIntoView;
    try {
      setupGateway(makeStatus());
      renderRuntime("/admin/gateway#updates");
      const section = await findUpdatesSection();
      expect(section.id).toBe("updates");
      await waitFor(() => expect(scrollIntoView).toHaveBeenCalledWith({ behavior: "smooth", block: "start" }));
    } finally {
      Element.prototype.scrollIntoView = original;
    }
  });

  it("opens ArcUpdateDialog from Admin with manual-upgrade warning, release notes link, and Copy command", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    setupGateway(
      makeStatus({
        pendingArc: {
          version: "4.1.2",
          releasedAt: "2026-12-24",
          summary: "Signed updates and faster startup.",
          releaseNotesUrl: "https://github.com/1p-dev/arc/releases/tag/v4.1.2",
          minDockerEngine: "26.0.0",
          minDockerCompose: "2.26.0",
          requiresManualUpgrade: true,
          manualReason: "Docker Engine 26.0 is required.",
          url: "https://updates.1p.dev/arc/4.1.2.json",
          sha256: "a".repeat(64),
        },
      }),
    );

    renderRuntime();
    const section = await findUpdatesSection();
    fireEvent.click(within(section).getByRole("button", { name: "How to update" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("Update Arc to v4.1.2")).toBeTruthy();
    expect(within(dialog).getByText("v4.1.1 → v4.1.2")).toBeTruthy();
    expect(within(dialog).getByText("Signed by 1p.dev")).toBeTruthy();
    expect(within(dialog).getByText("Docker Engine 26.0 is required.")).toBeTruthy();
    expect(within(dialog).getByText("cd ~/arc && ./upgrade.sh v4.1.2")).toBeTruthy();
    expect(within(dialog).getByText(/If Arc is installed in another folder, use that folder instead of/)).toBeTruthy();
    expect(within(dialog).getByRole("link", { name: /Release notes/ })).toHaveAttribute(
      "href",
      "https://github.com/1p-dev/arc/releases/tag/v4.1.2",
    );

    fireEvent.click(within(dialog).getByRole("button", { name: "Copy" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("cd ~/arc && ./upgrade.sh v4.1.2"));
    expect(within(dialog).getByRole("button", { name: "Copied" })).toBeTruthy();
  });

  it("opens ModelUpdateReviewDialog from Admin with long timeouts, real dates, retired copy, preview.availableRevision seen, applied: false, retry, and slow spinner", async () => {
    const samplePreview: ModelsPreviewResult = {
      upToDate: false,
      currentModelsDate: "2026-12-14T10:00:00Z",
      availableModelsDate: "2026-12-24T11:32:40Z",
      currentRevision: 242,
      availableRevision: 244,
      summary: "4 models added, 1 retired",
      added: [
        { provider: "deepseek", id: "deepseek-v4-1", name: "DeepSeek V4.1", releasedAt: "2026-12-22", tagline: null, hasAccount: false },
        { provider: "anthropic", id: "claude-sonnet-5-6", name: "Claude Sonnet 5.6", releasedAt: "2026-12-24", tagline: null, hasAccount: true },
      ],
      updated: [
        { provider: "openai", id: "gpt-5", name: "GPT-5", changes: ["pricing", "context limits"], hasAccount: true },
      ],
      retired: [
        {
          provider: "anthropic",
          id: "claude-opus-4-6",
          name: "Claude Opus 4.6",
          hasAccount: true,
          successorId: "claude-opus-5-6",
          successorName: "Claude Opus 5.6",
          sameAccountOnly: true,
          costsMore: true,
          stopsIfUnavailableOnAccount: true,
        },
        {
          provider: "mistral",
          id: "mistral-legacy",
          name: "Mistral Legacy",
          hasAccount: false,
          successorId: null,
          successorName: null,
          sameAccountOnly: true,
          costsMore: false,
          stopsIfUnavailableOnAccount: true,
        },
      ],
      news: [{ revision: 244, text: "New Claude 5.6 models are ready for connected accounts." }],
    };

    const pending = makeStatus({
      pendingModels: {
        revision: 244,
        publishedAt: "2026-12-24T11:32:40Z",
        url: "https://models.1p.dev/models/index.json",
        sha256: "b".repeat(64),
        summary: "4 models added, 1 retired",
      },
    });
    const afterApplied = makeStatus({
      currentModelsDate: "2026-12-25T16:00:00Z",
      currentModelsSource: "cache",
      currentModelsRevision: 246,
      pendingModels: null,
    });

    let previewAttempt = 0;
    let refuseApply = true;
    setupGateway(pending, async (method) => {
      if (method === UPDATES_PREVIEW_MODELS_METHOD) {
        previewAttempt += 1;
        if (previewAttempt === 1) {
          return { ok: false, error: { code: "INVALID_REQUEST", message: "bad sig", details: { kind: "signature" } } };
        }
        return { ok: true, payload: samplePreview };
      }
      if (method === UPDATES_APPLY_MODELS_METHOD) {
        if (refuseApply) {
          return { ok: false, error: { code: "INVALID_REQUEST", message: "refused", details: { code: "owner_only" } } };
        }
        return {
          ok: true,
          payload: {
            applied: true,
            revision: 246,
            previousRevision: 242,
            changedProviders: ["anthropic"],
            status: afterApplied,
          },
        };
      }
      if (method === "ui.prefs.set") return { ok: true, payload: {} };
      return undefined;
    });

    const first = renderRuntime();
    const section = await findUpdatesSection();
    fireEvent.click(within(section).getByRole("button", { name: "Review & apply" }));
    const dialog = await screen.findByRole("dialog");
    expect((await within(dialog).findByRole("alert")).textContent).toContain("couldn't be verified");
    expect(dialog.textContent).not.toContain("Verified against 1p.dev's signing key.");
    expect(within(dialog).getByText("Nothing changes until you apply.")).toBeTruthy();
    expect(within(dialog).getByRole("button", { name: "Update model list" })).toBeDisabled();

    fireEvent.click(within(dialog).getByRole("button", { name: "Try again" }));
    await waitFor(() =>
      expect(state.request).toHaveBeenCalledWith(
        UPDATES_PREVIEW_MODELS_METHOD,
        {},
        { timeoutMs: UPDATES_PREVIEW_MODELS_TIMEOUT_MS },
      ),
    );
    await waitFor(() => expect(within(dialog).getByText("14 Dec → 24 Dec 2026")).toBeTruthy());
    expect(within(dialog).getByText("Verified against 1p.dev's signing key. Nothing changes until you apply.")).toBeTruthy();

    // Connected account sorted first; providerDisplayName("anthropic") === "Claude"; no revision numbers.
    const addedRows = dialog.querySelectorAll('[data-preview-row="added"]');
    expect(addedRows).toHaveLength(2);
    expect(addedRows[0].textContent).toContain("Claude Sonnet 5.6");
    expect(addedRows[0].textContent).toContain("Claude");
    expect(addedRows[0].textContent).toContain("Connected account");
    expect(addedRows[1].textContent).toContain("DeepSeek V4.1");
    expect(within(dialog).getByText("pricing, context limits")).toBeTruthy();
    expect(
      within(dialog).getByText(
        "Pinned chats move to Claude Opus 5.6 on the same account (costs more, or uses up a plan faster). If that account doesn't have it, the chat stops and asks.",
      ),
    ).toBeTruthy();
    expect(within(dialog).getByText("Pinned chats stop on their next message and ask what to pick.")).toBeTruthy();
    expect(dialog.textContent).not.toContain("242");
    expect(dialog.textContent).not.toContain("244");

    // Refused apply stays open with error.
    fireEvent.click(within(dialog).getByRole("button", { name: "Update model list" }));
    expect((await within(dialog).findByRole("alert")).textContent).toContain(
      "Only the installation owner can apply model list updates.",
    );

    // Successful apply passes long timeout, marks preview.availableRevision (244) seen, not newer 246.
    refuseApply = false;
    fireEvent.click(within(dialog).getByRole("button", { name: "Update model list" }));
    await waitFor(() =>
      expect(state.request).toHaveBeenCalledWith(
        UPDATES_APPLY_MODELS_METHOD,
        {},
        { timeoutMs: UPDATES_APPLY_MODELS_TIMEOUT_MS },
      ),
    );
    await waitFor(() =>
      expect(state.request).toHaveBeenCalledWith("ui.prefs.set", { prefs: { "modelNews.seenRevision": 244 } }, undefined),
    );
    expect(state.request).not.toHaveBeenCalledWith("ui.prefs.set", { prefs: { "modelNews.seenRevision": 246 } }, undefined);
    expect(state.toastSuccess).toHaveBeenCalledWith("Model list updated.");
    first.unmount();

    // applied: false -> "Your model list was already up to date." + slow preview spinner > 300 ms.
    vi.useFakeTimers({ shouldAdvanceTime: true });
    resetUpdatesStoreForTests(gateway as unknown as GatewayClient);
    clearUiPrefsCache(gateway as unknown as GatewayClient);
    state.request.mockReset();
    state.toastSuccess.mockReset();

    let resolvePreview: ((value: unknown) => void) | null = null;
    setupGateway(pending, (method) => {
      if (method === UPDATES_PREVIEW_MODELS_METHOD) {
        return new Promise((resolve) => {
          resolvePreview = resolve;
        });
      }
      if (method === UPDATES_APPLY_MODELS_METHOD) {
        return Promise.resolve({
          ok: true,
          payload: {
            applied: false,
            revision: 244,
            previousRevision: 244,
            changedProviders: [],
            status: { ...afterApplied, currentModelsRevision: 244 },
          },
        });
      }
      if (method === "ui.prefs.set") return Promise.resolve({ ok: true, payload: {} });
      return undefined;
    });

    renderRuntime();
    const sec2 = await findUpdatesSection();
    fireEvent.click(within(sec2).getByRole("button", { name: "Review & apply" }));
    const dialog2 = await screen.findByRole("dialog");
    expect(dialog2.textContent).not.toContain("Verified against 1p.dev's signing key.");
    expect(within(dialog2).queryByText("Checking model list changes…")).toBeNull();
    await act(async () => {
      vi.advanceTimersByTime(350);
    });
    expect(within(dialog2).getByText("Checking model list changes…")).toBeTruthy();
    expect(dialog2.textContent).not.toContain("Verified against 1p.dev's signing key.");
    await act(async () => {
      resolvePreview?.({ ok: true, payload: samplePreview });
    });
    await waitFor(() => expect(within(dialog2).getByText("Claude Sonnet 5.6")).toBeTruthy());
    expect(within(dialog2).getByText("Verified against 1p.dev's signing key. Nothing changes until you apply.")).toBeTruthy();
    fireEvent.click(within(dialog2).getByRole("button", { name: "Update model list" }));
    await waitFor(() => expect(state.toastSuccess).toHaveBeenCalledWith("Your model list was already up to date."));
    expect(state.toastSuccess).not.toHaveBeenCalledWith("Model list updated.");
  });
});
