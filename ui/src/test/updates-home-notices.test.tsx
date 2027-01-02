/** @vitest-environment jsdom */

import fs from "node:fs";
import path from "node:path";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GatewayClient } from "@/gateway/client";
import { GatewayRequestError } from "@/gateway/requestError";
import { clearUiPrefsCache } from "@/gateway/uiPrefsCache";
import {
  resetUpdatesStoreForTests,
  UPDATES_DISMISS_CHOICE_PROMPT_METHOD,
  UPDATES_SET_POLICY_METHOD,
  UPDATES_STATUS_CHANGED_EVENT,
  UPDATES_STATUS_METHOD,
  type UpdatesStatusSnapshot,
} from "@/gateway/updatesApi";

const mocks = vi.hoisted(() => {
  const eventSubs = new Map<string, Set<(payload: unknown) => void>>();
  const statusSubs = new Set<(status: string, error?: string) => void>();
  const toastSuccess = vi.fn();
  const toastError = vi.fn();
  return {
    request: vi.fn(),
    features: { current: null as { methods: string[]; events: string[] } | null },
    eventSubs,
    statusSubs,
    toastSuccess,
    toastError,
    gateway: {
      get features() {
        return mocks.features.current;
      },
      request: (...args: unknown[]) => mocks.request(...args),
      on(event: string, handler: (payload: unknown) => void) {
        let set = eventSubs.get(event);
        if (!set) {
          set = new Set();
          eventSubs.set(event, set);
        }
        set.add(handler);
        return () => set!.delete(handler);
      },
      onStatus(handler: (status: string, error?: string) => void) {
        statusSubs.add(handler);
        return () => statusSubs.delete(handler);
      },
    },
  };
});

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => mocks.gateway,
  useFeatures: () => mocks.features.current,
}));
vi.mock("sonner", () => ({
  toast: {
    success: (...args: unknown[]) => mocks.toastSuccess(...args),
    error: (...args: unknown[]) => mocks.toastError(...args),
  },
}));

import { UpdatesChoiceNotice } from "@/components/chat-home/notices/UpdatesChoiceNotice";

const ALL_METHODS = [UPDATES_STATUS_METHOD, UPDATES_SET_POLICY_METHOD, UPDATES_DISMISS_CHOICE_PROMPT_METHOD];

function baseStatus(overrides: Partial<UpdatesStatusSnapshot> = {}): UpdatesStatusSnapshot {
  return {
    installKind: "compose",
    isHosted: false,
    currentArcVersion: "4.1.1",
    currentModelsDate: "2026-12-14T10:00:00Z",
    currentModelsSource: "bundled",
    currentModelsRevision: 242,
    policy: {
      arc: "off",
      models: "auto",
      configuredArc: null,
      configuredModels: null,
      choiceSetAt: null,
      modelsLockedByEnv: false,
      pollingEnabled: true,
    },
    needsChoice: true,
    showChoiceNotice: true,
    choicePromptDismissedCount: 0,
    choicePromptHiddenUntil: null,
    checking: false,
    applyingModels: false,
    lastCheckedAt: null,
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

const SAMPLE_PENDING_ARC = {
  version: "4.1.2",
  releasedAt: "2026-12-24",
  summary: "Signed updates and faster startup.",
  releaseNotesUrl: "https://github.com/1p-dev/arc/releases/tag/v4.1.2",
  minDockerEngine: "26.0.0",
  minDockerCompose: "2.26.0",
  requiresManualUpgrade: false,
  manualReason: null,
  url: "https://updates.1p.dev/arc/4.1.2.0123456789abcdef.json",
  sha256: "a".repeat(64),
};

const SAMPLE_PENDING_MODELS = {
  revision: 244,
  publishedAt: "2026-12-24T11:32:40Z",
  url: "https://models.1p.dev/models/index.json",
  sha256: "b".repeat(64),
  summary: "4 models added, 1 retired",
};

function advertise(methods: string[] = ALL_METHODS) {
  mocks.features.current = { methods, events: [UPDATES_STATUS_CHANGED_EVENT] };
}

let fetchSpy: ReturnType<typeof vi.spyOn>;
let consoleErrorSpy: ReturnType<typeof vi.spyOn>;
let consoleWarnSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  window.localStorage.clear();
  resetUpdatesStoreForTests(mocks.gateway as unknown as GatewayClient);
  clearUiPrefsCache(mocks.gateway as unknown as GatewayClient);
  mocks.request.mockReset();
  mocks.eventSubs.clear();
  mocks.statusSubs.clear();
  mocks.features.current = null;
  mocks.toastSuccess.mockReset();
  mocks.toastError.mockReset();
  fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("page must never fetch externally"));
  consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  consoleWarnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("HomeNotices priority order", () => {
  it("lists PlatformUpgradeNotice, UpdatesChoiceNotice, DecisionModelNotice in order and omits waiting self-hosted updates", () => {
    const src = fs.readFileSync(path.resolve(__dirname, "../components/chat-home/notices/HomeNotices.tsx"), "utf8");
    const p1 = src.indexOf("Notice: PlatformUpgradeNotice");
    const p2 = src.indexOf("Notice: UpdatesChoiceNotice");
    const p3 = src.indexOf("Notice: DecisionModelNotice");
    expect(p1).toBeGreaterThan(-1);
    expect(p2).toBeGreaterThan(p1);
    expect(p3).toBeGreaterThan(p2);
    expect(src).not.toContain("SelfHostedUpdatesNotice");
  });
});

describe("older runtimes, hosted installations, and waiting updates", () => {
  it("renders nothing, calls nothing, and logs no error on an older runtime without updates.status", () => {
    advertise(["status"]);
    const first = render(<UpdatesChoiceNotice />);
    expect(first.container).toBeEmptyDOMElement();
    expect(mocks.request).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(consoleErrorSpy).not.toHaveBeenCalled();
    expect(consoleWarnSpy).not.toHaveBeenCalled();
  });

  it("renders nothing on hosted installations", async () => {
    advertise();
    mocks.request.mockResolvedValue({
      ok: true,
      payload: baseStatus({
        installKind: "hosted",
        isHosted: true,
        needsChoice: false,
        showChoiceNotice: false,
        policy: { ...baseStatus().policy, arc: "platform", models: "auto", pollingEnabled: true },
        pendingArc: SAMPLE_PENDING_ARC,
        pendingModels: SAMPLE_PENDING_MODELS,
      }),
    });
    const { container } = render(<UpdatesChoiceNotice />);
    await waitFor(() => expect(mocks.request).toHaveBeenCalledWith(UPDATES_STATUS_METHOD, {}));
    expect(container).toBeEmptyDOMElement();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("renders nothing on the start page when a choice is already saved, even with both Arc and models waiting", async () => {
    advertise();
    mocks.request.mockResolvedValue({
      ok: true,
      payload: baseStatus({
        needsChoice: false,
        showChoiceNotice: false,
        policy: {
          arc: "notify",
          models: "notify",
          configuredArc: "notify",
          configuredModels: "notify",
          choiceSetAt: "2026-12-25T10:00:00Z",
          modelsLockedByEnv: false,
          pollingEnabled: true,
        },
        pendingArc: SAMPLE_PENDING_ARC,
        pendingModels: SAMPLE_PENDING_MODELS,
      }),
    });
    const { container } = render(<UpdatesChoiceNotice />);
    await waitFor(() => expect(mocks.request).toHaveBeenCalledWith(UPDATES_STATUS_METHOD, {}));
    expect(container).toBeEmptyDOMElement();
  });
});

describe("UpdatesChoiceNotice and UpdatesChoiceDialog", () => {
  it("shows the first-visit notice and lets × hide for a week without saving policy", async () => {
    advertise();
    const initial = baseStatus();
    const snoozed = baseStatus({
      showChoiceNotice: false,
      choicePromptDismissedCount: 1,
      choicePromptHiddenUntil: "2027-01-01T15:00:00Z",
    });
    mocks.request.mockImplementation(async (method: string) => {
      if (method === UPDATES_STATUS_METHOD) return { ok: true, payload: initial };
      if (method === UPDATES_DISMISS_CHOICE_PROMPT_METHOD) return { ok: true, payload: { status: snoozed } };
      return { ok: false, error: { code: "INVALID_REQUEST", message: `unexpected ${method}` } };
    });

    const { container } = render(<UpdatesChoiceNotice />);
    const banner = await screen.findByRole("status");
    expect(banner.textContent).toContain("Choose how Arc checks for new versions and notices from 1p.");
    expect(banner.textContent).not.toContain("Nothing is fetched");

    fireEvent.click(screen.getByRole("button", { name: "Hide for a week" }));
    await waitFor(() => expect(mocks.request).toHaveBeenCalledWith(UPDATES_DISMISS_CHOICE_PROMPT_METHOD, {}));
    expect(mocks.request).not.toHaveBeenCalledWith(UPDATES_SET_POLICY_METHOD, expect.anything());
    expect(container).toBeEmptyDOMElement();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("keeps the notice visible with an alert when × dismissal is refused", async () => {
    advertise();
    mocks.request.mockImplementation(async (method: string) => {
      if (method === UPDATES_STATUS_METHOD) return { ok: true, payload: baseStatus() };
      if (method === UPDATES_DISMISS_CHOICE_PROMPT_METHOD) {
        return { ok: false, error: { code: "INVALID_REQUEST", message: "refused", details: { code: "owner_only" } } };
      }
      return { ok: true, payload: {} };
    });

    render(<UpdatesChoiceNotice />);
    await screen.findByRole("status");
    fireEvent.click(screen.getByRole("button", { name: "Hide for a week" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Only the installation owner can hide this notice.");
    expect(screen.getByRole("button", { name: "Choose settings" })).toBeTruthy();
  });

  it("opens the choice dialog with models preselected to auto, Phase 1 Arc options only, closes with × without saving, and supports Turn both off and Save choices", async () => {
    advertise();
    const initial = baseStatus();
    const keptOff = baseStatus({
      needsChoice: false,
      showChoiceNotice: false,
      policy: {
        arc: "off",
        models: "off",
        configuredArc: "off",
        configuredModels: "off",
        choiceSetAt: "2026-12-25T15:00:00Z",
        modelsLockedByEnv: false,
        pollingEnabled: false,
      },
    });
    mocks.request.mockImplementation(async (method: string) => {
      if (method === UPDATES_STATUS_METHOD) return { ok: true, payload: initial };
      if (method === UPDATES_SET_POLICY_METHOD) return { ok: true, payload: { status: keptOff } };
      return { ok: true, payload: {} };
    });

    render(<UpdatesChoiceNotice />);
    fireEvent.click(await screen.findByRole("button", { name: "Choose settings" }));
    const dialog = await screen.findByRole("dialog");

    expect(within(dialog).getByText("Choose how Arc checks for updates")).toBeTruthy();
    expect(
      within(dialog).getByText(
        "New versions of Arc and notices from 1p wait until you choose. You can change this any time in Admin → Runtime.",
      ),
    ).toBeTruthy();
    expect(
      within(dialog).getByText(
        "Puts a notice in your Inbox when new models arrive, so you can review and apply them yourself.",
      ),
    ).toBeTruthy();
    expect(within(dialog).getByText("No checks for new versions, and no notices from 1p.")).toBeTruthy();
    expect(within(dialog).getByText(/updates\.1p\.dev/)).toBeTruthy();
    expect(within(dialog).getByText(/models\.1p\.dev/)).toBeTruthy();

    // Models defaults to "Update automatically".
    const modelsGroup = within(dialog).getByRole("radiogroup", { name: "New models" });
    expect(within(modelsGroup).getByRole("radio", { name: /Update automatically/ })).toHaveAttribute(
      "aria-checked",
      "true",
    );

    // Phase 1 only: New versions of Arc has ONLY 2 options (Tell me first and Off), never Update automatically.
    const arcGroup = within(dialog).getByRole("radiogroup", { name: "New versions of Arc" });
    expect(within(arcGroup).getAllByRole("radio")).toHaveLength(2);
    expect(within(arcGroup).queryByText(/Update automatically/i)).toBeNull();

    // Closing dialog with × saves nothing.
    fireEvent.click(within(dialog).getByRole("button", { name: "Close without choosing" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(mocks.request).not.toHaveBeenCalledWith(UPDATES_SET_POLICY_METHOD, expect.anything());

    // Re-open and press Turn both off -> sends keepBothOff: true.
    fireEvent.click(screen.getByRole("button", { name: "Choose settings" }));
    const dialog2 = await screen.findByRole("dialog");
    fireEvent.click(within(dialog2).getByRole("button", { name: "Turn both off" }));
    await waitFor(() => expect(mocks.request).toHaveBeenCalledWith(UPDATES_SET_POLICY_METHOD, { keepBothOff: true }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(mocks.toastSuccess).toHaveBeenCalledWith("Update checks turned off.");
  });

  it("uses the same intro for cached lists without upgraded-install copy, and keeps models automatic when answering only Arc versions", async () => {
    advertise();
    const initial = baseStatus({ currentModelsSource: "cache" });
    const saved = baseStatus({
      needsChoice: false,
      showChoiceNotice: false,
      policy: {
        arc: "off",
        models: "auto",
        configuredArc: "off",
        configuredModels: "auto",
        choiceSetAt: "2026-12-25T15:00:00Z",
        modelsLockedByEnv: false,
        pollingEnabled: true,
      },
    });
    mocks.request.mockImplementation(async (method: string) => {
      if (method === UPDATES_STATUS_METHOD) return { ok: true, payload: initial };
      if (method === UPDATES_SET_POLICY_METHOD) return { ok: true, payload: { status: saved } };
      return { ok: true, payload: {} };
    });

    render(<UpdatesChoiceNotice />);
    const notice = await screen.findByRole("status");
    expect(notice.textContent).not.toContain("Earlier versions updated your model list automatically");

    fireEvent.click(screen.getByRole("button", { name: "Choose settings" }));
    const dialog = await screen.findByRole("dialog");
    expect(
      within(dialog).getByText(
        "New versions of Arc and notices from 1p wait until you choose. You can change this any time in Admin → Runtime.",
      ),
    ).toBeTruthy();
    expect(dialog.textContent).not.toContain("Earlier versions updated your model list automatically");
    expect(within(dialog).getByText("Stay on the model list you have now.")).toBeTruthy();

    // Answer only the Arc versions question (pick Off) and click Save choices -> keeps models on "auto".
    const arcGroup = within(dialog).getByRole("radiogroup", { name: "New versions of Arc" });
    fireEvent.click(within(arcGroup).getByRole("radio", { name: /Off/ }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Save choices" }));
    await waitFor(() =>
      expect(mocks.request).toHaveBeenCalledWith(UPDATES_SET_POLICY_METHOD, { arc: "off", models: "auto" }),
    );
  });

  it("never looks saved when updates.setPolicy is refused or disconnects", async () => {
    advertise();
    mocks.request.mockImplementation(async (method: string) => {
      if (method === UPDATES_STATUS_METHOD) return { ok: true, payload: baseStatus() };
      if (method === UPDATES_SET_POLICY_METHOD) {
        return { ok: false, error: { code: "INVALID_REQUEST", message: "refused", details: { code: "owner_only" } } };
      }
      return { ok: true, payload: {} };
    });

    render(<UpdatesChoiceNotice />);
    fireEvent.click(await screen.findByRole("button", { name: "Choose settings" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Save choices" }));

    const alert = await within(dialog).findByRole("alert");
    expect(alert.textContent).toContain("Your choice was not saved.");
    expect(screen.getByRole("dialog")).toBeTruthy();

    // connection_lost after sending: choice may have been saved.
    mocks.request.mockImplementation(async (method: string) => {
      if (method === UPDATES_SET_POLICY_METHOD) {
        throw new GatewayRequestError("Disconnected", "connection_lost");
      }
      return { ok: true, payload: baseStatus() };
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save choices" }));
    await waitFor(() =>
      expect(within(dialog).getByRole("alert").textContent).toContain(
        "No answer from Arc. Your choice may have been saved. Check it here once Arc is connected again.",
      ),
    );
    expect(screen.getByRole("dialog")).toBeTruthy();

    // Only not_connected proves the choice was not saved.
    mocks.request.mockImplementation(async (method: string) => {
      if (method === UPDATES_SET_POLICY_METHOD) {
        throw new GatewayRequestError("Not connected", "not_connected");
      }
      return { ok: true, payload: baseStatus() };
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save choices" }));
    await waitFor(() =>
      expect(within(dialog).getByRole("alert").textContent).toContain(
        "Not connected to the runtime. Your choice was not saved.",
      ),
    );
    expect(screen.getByRole("dialog")).toBeTruthy();
  });

  it("keeps action buttons and save errors in a fixed footer outside the scrolling body", async () => {
    advertise();
    mocks.request.mockImplementation(async (method: string) => {
      if (method === UPDATES_STATUS_METHOD) {
        return {
          ok: true,
          payload: baseStatus({
            currentModelsSource: "cache",
          }),
        };
      }
      if (method === UPDATES_SET_POLICY_METHOD) {
        return { ok: false, error: { code: "INVALID_REQUEST", message: "refused", details: { code: "owner_only" } } };
      }
      return { ok: true, payload: {} };
    });

    render(<UpdatesChoiceNotice />);
    fireEvent.click(await screen.findByRole("button", { name: "Choose settings" }));
    const dialog = await screen.findByRole("dialog");

    const footer = dialog.querySelector("[data-updates-choice-footer]");
    expect(footer).not.toBeNull();
    expect(footer!.className).toContain("shrink-0");
    expect(within(footer as HTMLElement).getByRole("button", { name: "Turn both off" })).toBeTruthy();
    expect(within(footer as HTMLElement).getByRole("button", { name: "Save choices" })).toBeTruthy();
    expect(within(footer as HTMLElement).queryByRole("radiogroup", { name: "New models" })).toBeNull();

    const scrollingFrame = footer!.previousElementSibling as HTMLElement | null;
    expect(scrollingFrame).not.toBeNull();
    expect(within(scrollingFrame!).getByText("Choose how Arc checks for updates")).toBeTruthy();
    expect(within(scrollingFrame!).getByRole("radiogroup", { name: "New models" })).toBeTruthy();
    expect(within(scrollingFrame!).getByRole("radiogroup", { name: "New versions of Arc" })).toBeTruthy();
    expect(within(scrollingFrame!).getByRole("button", { name: "Close without choosing" })).toBeTruthy();
    expect(within(scrollingFrame!).queryByRole("button", { name: "Save choices" })).toBeNull();

    fireEvent.click(within(footer as HTMLElement).getByRole("button", { name: "Save choices" }));
    const alert = await within(footer as HTMLElement).findByRole("alert");
    expect(alert.textContent).toContain("Your choice was not saved.");
    expect(within(scrollingFrame!).queryByRole("alert")).toBeNull();
  });

  it("handles env-disabled model updates in the choice dialog by locking models to off", async () => {
    advertise();
    const locked = baseStatus({
      policy: { ...baseStatus().policy, modelsLockedByEnv: true },
    });
    const saved = baseStatus({
      needsChoice: false,
      showChoiceNotice: false,
      policy: {
        arc: "notify",
        models: "off",
        configuredArc: "notify",
        configuredModels: "off",
        choiceSetAt: "2026-12-25T15:00:00Z",
        modelsLockedByEnv: true,
        pollingEnabled: true,
      },
    });
    mocks.request.mockImplementation(async (method: string) => {
      if (method === UPDATES_STATUS_METHOD) return { ok: true, payload: locked };
      if (method === UPDATES_SET_POLICY_METHOD) return { ok: true, payload: { status: saved } };
      return { ok: true, payload: {} };
    });

    render(<UpdatesChoiceNotice />);
    fireEvent.click(await screen.findByRole("button", { name: "Choose settings" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/PLAYER_ONE_MODEL_CATALOGUE_REFRESH=off/)).toBeTruthy();

    fireEvent.click(within(dialog).getByRole("button", { name: "Save choices" }));
    await waitFor(() =>
      expect(mocks.request).toHaveBeenCalledWith(UPDATES_SET_POLICY_METHOD, { arc: "notify", models: "off" }),
    );
  });

  it("shows a loading spinner after 300 ms for a slow policy save", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    advertise();

    let resolveSave: ((value: unknown) => void) | null = null;
    const saved = baseStatus({
      needsChoice: false,
      showChoiceNotice: false,
      policy: {
        arc: "notify",
        models: "notify",
        configuredArc: "notify",
        configuredModels: "notify",
        choiceSetAt: "2026-12-25T15:00:00Z",
        modelsLockedByEnv: false,
        pollingEnabled: true,
      },
    });
    mocks.request.mockImplementation((method: string) => {
      if (method === UPDATES_STATUS_METHOD) return Promise.resolve({ ok: true, payload: baseStatus() });
      if (method === UPDATES_SET_POLICY_METHOD) {
        return new Promise((resolve) => {
          resolveSave = resolve;
        });
      }
      return Promise.resolve({ ok: true, payload: {} });
    });

    render(<UpdatesChoiceNotice />);
    fireEvent.click(await screen.findByRole("button", { name: "Choose settings" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Save choices" }));
    expect(within(dialog).queryByText("Saving…")).toBeNull();
    await act(async () => {
      vi.advanceTimersByTime(350);
    });
    expect(within(dialog).getByRole("button", { name: "Saving…" })).toBeDisabled();
    await act(async () => {
      resolveSave?.({ ok: true, payload: { status: saved } });
    });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("reads updates.status afresh when the first listener returns after all listeners unmounted", async () => {
    advertise();
    let current = baseStatus();
    mocks.request.mockImplementation(async (method: string) => {
      if (method === UPDATES_STATUS_METHOD) return { ok: true, payload: current };
      return { ok: true, payload: {} };
    });

    const first = render(<UpdatesChoiceNotice />);
    expect((await screen.findByRole("status")).textContent).toContain("Choose how Arc checks");
    expect(mocks.request).toHaveBeenCalledTimes(1);

    // Leaving Home unmounts the last listener and drops the live event subscription.
    first.unmount();
    expect(mocks.eventSubs.get(UPDATES_STATUS_CHANGED_EVENT)?.size ?? 0).toBe(0);

    // Another browser saves the choice while Home is closed.
    current = baseStatus({
      needsChoice: false,
      showChoiceNotice: false,
      policy: {
        arc: "notify",
        models: "notify",
        configuredArc: "notify",
        configuredModels: "notify",
        choiceSetAt: "2026-12-25T15:30:00Z",
        modelsLockedByEnv: false,
        pollingEnabled: true,
      },
    });

    // Returning to Home must re-read updates.status instead of serving the stale cached prompt.
    const { container } = render(<UpdatesChoiceNotice />);
    await waitFor(() =>
      expect(mocks.request.mock.calls.filter(([method]) => method === UPDATES_STATUS_METHOD)).toHaveLength(2),
    );
    await waitFor(() => expect(container).toBeEmptyDOMElement());
  });

  it("keeps an open choice dialog and its picked selection across a transient features === null reconnect", async () => {
    advertise();
    mocks.request.mockResolvedValue({ ok: true, payload: baseStatus() });

    const view = render(<UpdatesChoiceNotice />);
    fireEvent.click(await screen.findByRole("button", { name: "Choose settings" }));
    const dialog = await screen.findByRole("dialog");

    const autoRadio = within(dialog).getByRole("radio", { name: /Update automatically/ });
    fireEvent.click(autoRadio);
    expect(autoRadio).toHaveAttribute("aria-checked", "true");

    // Phone wake / forceReconnectNow clears features to null before the new hello-ok arrives.
    mocks.features.current = null;
    view.rerender(<UpdatesChoiceNotice />);

    const stillOpen = screen.getByRole("dialog");
    expect(within(stillOpen).getByRole("radio", { name: /Update automatically/ })).toHaveAttribute(
      "aria-checked",
      "true",
    );

    // Reconnecting to a runtime that still supports updates keeps the dialog and selection intact.
    advertise();
    view.rerender(<UpdatesChoiceNotice />);
    expect(within(screen.getByRole("dialog")).getByRole("radio", { name: /Update automatically/ })).toHaveAttribute(
      "aria-checked",
      "true",
    );

    // Reconnecting to an older runtime without updates.status hides the notice and closes the dialog.
    mocks.features.current = { methods: ["status"], events: [] };
    view.rerender(<UpdatesChoiceNotice />);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("shows compose vs non-compose copy in the choice dialog for compose, source, and missing installKind", async () => {
    const cases: Array<{ label: string; wirePayload: Record<string, unknown>; expectCompose: boolean }> = [
      { label: "compose", wirePayload: { ...baseStatus({ installKind: "compose" }) }, expectCompose: true },
      { label: "source", wirePayload: { ...baseStatus({ installKind: "source" }) }, expectCompose: false },
      {
        label: "missing",
        wirePayload: (() => {
          const copy: Record<string, unknown> = { ...baseStatus() };
          delete copy.installKind;
          return copy;
        })(),
        expectCompose: false,
      },
    ];

    for (const c of cases) {
      cleanup();
      resetUpdatesStoreForTests(mocks.gateway as unknown as GatewayClient);
      mocks.request.mockReset();
      advertise();
      mocks.request.mockResolvedValue({ ok: true, payload: c.wirePayload });

      const choiceView = render(<UpdatesChoiceNotice />);
      fireEvent.click(await screen.findByRole("button", { name: "Choose settings" }));
      const choiceDialog = await screen.findByRole("dialog");
      if (c.expectCompose) {
        expect(
          within(choiceDialog).getByText(
            "Puts a notice in your Inbox when a new version is out, with what changed and how to update. Also brings you notices from 1p.",
          ),
        ).toBeTruthy();
      } else {
        expect(
          within(choiceDialog).getByText(
            "Puts a notice in your Inbox when a new version is out, with what changed. Also brings you notices from 1p.",
          ),
        ).toBeTruthy();
        expect(choiceDialog.textContent).not.toContain("how to update");
      }
      choiceView.unmount();
    }
  });

  it("labels the × button 'Hide from Home' instead of 'Hide for a week' on the one-week return visit", async () => {
    advertise();
    mocks.request.mockResolvedValue({
      ok: true,
      payload: baseStatus({ choicePromptDismissedCount: 1 }),
    });

    render(<UpdatesChoiceNotice />);
    const hideBtn = await screen.findByRole("button", { name: "Hide from Home" });
    expect(hideBtn.getAttribute("title")).toBe("Hide from Home");
    expect(screen.queryByRole("button", { name: "Hide for a week" })).toBeNull();
  });

  it("discards a stale in-flight updates.status read when a newer push arrives or reconnect drops updates support", async () => {
    advertise();
    let resolveStaleRead: ((value: unknown) => void) | null = null;
    mocks.request.mockImplementation((method: string) => {
      if (method === UPDATES_STATUS_METHOD) {
        return new Promise((resolve) => {
          resolveStaleRead = resolve;
        });
      }
      return Promise.resolve({ ok: true, payload: {} });
    });

    const view = render(<UpdatesChoiceNotice />);
    await waitFor(() => expect(resolveStaleRead).not.toBeNull());

    // Newer push arrives while the initial read is still in flight.
    const chosen = baseStatus({
      needsChoice: false,
      showChoiceNotice: false,
      policy: {
        arc: "notify",
        models: "notify",
        configuredArc: "notify",
        configuredModels: "notify",
        choiceSetAt: "2026-12-28T11:00:00Z",
        modelsLockedByEnv: false,
        pollingEnabled: true,
      },
    });
    act(() => {
      for (const h of mocks.eventSubs.get(UPDATES_STATUS_CHANGED_EVENT) ?? []) {
        h({ status: chosen });
      }
    });

    // Now the stale initial read resolves with the older unchosen snapshot: must NOT overwrite the push.
    await act(async () => {
      resolveStaleRead?.({ ok: true, payload: baseStatus() });
    });
    expect(screen.queryByRole("status")).toBeNull();

    // onStatus("connected") with features === null or without updates.status must not call updates.status.
    const callsBefore = mocks.request.mock.calls.filter(([m]) => m === UPDATES_STATUS_METHOD).length;
    mocks.features.current = null;
    act(() => {
      for (const h of mocks.statusSubs) h("connected");
    });
    expect(mocks.request.mock.calls.filter(([m]) => m === UPDATES_STATUS_METHOD)).toHaveLength(callsBefore);

    // Reconnecting to an older runtime while a read is in flight discards the stale read too.
    mocks.features.current = { methods: ALL_METHODS, events: [UPDATES_STATUS_CHANGED_EVENT] };
    resolveStaleRead = null;
    act(() => {
      for (const h of mocks.statusSubs) h("connected");
    });
    await waitFor(() => expect(resolveStaleRead).not.toBeNull());

    mocks.features.current = { methods: ["status"], events: [] };
    act(() => {
      for (const h of mocks.statusSubs) h("connected");
    });
    view.rerender(<UpdatesChoiceNotice />);
    await act(async () => {
      resolveStaleRead?.({ ok: true, payload: baseStatus() });
    });
    expect(screen.queryByRole("status")).toBeNull();
  });
});
