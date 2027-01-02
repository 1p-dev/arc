/** @vitest-environment jsdom */

import fs from "node:fs";
import path from "node:path";
import type { ReactNode } from "react";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  startChat: vi.fn(),
  toastError: vi.fn(),
  gatewayStatus: "connected" as "connecting" | "connected" | "disconnected" | "error",
  readiness: {
    loading: false,
    hasModels: true as boolean | null,
    hasPlugin: true as boolean | null,
    onboarded: true as boolean | null,
    onboardingPending: false,
    error: null as string | null,
    recheck: vi.fn(),
    forceSetup: vi.fn(),
  },
}));

vi.mock("sonner", () => ({
  toast: {
    error: (...args: unknown[]) => mocks.toastError(...args),
  },
}));
vi.mock("@/hooks/useStartChat", () => ({
  useStartChat: () => mocks.startChat,
}));
vi.mock("@/components/setup/OnboardingGate", () => ({
  useReadiness: () => mocks.readiness,
}));
vi.mock("@/gateway/hooks", () => ({
  useGatewayStatus: () => ({ status: mocks.gatewayStatus, error: null }),
}));

import { DEFAULT_PROJECT_ICON_NAME, PROJECT_ICON_OPTIONS, getProjectIconOption } from "@/components/projects/project-icons";
import { COARSE_ROW } from "@/components/sidebar/drawer-rows";
import { StarterChatsSection, type StarterChatsSectionProps } from "@/components/sidebar/recent-chats/StarterChatsSection";
import {
  DISABLED_STARTER_CHATS_PREF,
  STARTER_CHATS,
  STARTER_CHATS_PREFS_KEY,
  coerceStarterChatsPref,
  mergeStarterChatsPref,
  remainingStarterChats,
  showsStarterChatsForScope,
} from "@/components/sidebar/recent-chats/starter-chats";
import {
  STARTER_CHAT_LAUNCH_TTL_MS,
  clearStarterChatLaunches,
  dismissStarterChats,
  endStarterChatLaunch,
  markStarterChatUsed,
  useStarterChats,
} from "@/components/sidebar/recent-chats/useStarterChats";
import type { GatewayClient } from "@/gateway/client";
import { GatewayContext } from "@/gateway/store";
import { clearUiPrefsCache, loadUiPrefs } from "@/gateway/uiPrefsCache";
import { DEFAULT_SIDEBAR_FILTER } from "@/lib/sidebarFilter";

type Listener = (payload: unknown) => void;

function makeFakeGateway(initialPrefs: Record<string, unknown> = {}) {
  const listeners = new Map<string, Set<Listener>>();
  const stored: Record<string, unknown> = { ...initialPrefs };
  const requests: Array<{ method: string; params: unknown }> = [];
  const gateway = {
    status: "connected" as const,
    error: null,
    request: vi.fn(async (method: string, params?: unknown) => {
      requests.push({ method, params });
      if (method === "ui.prefs.get") {
        return { ok: true, payload: { prefs: { ...stored } } };
      }
      if (method === "ui.prefs.set") {
        const prefs = (params as { prefs?: Record<string, unknown> } | undefined)?.prefs ?? {};
        for (const [k, v] of Object.entries(prefs)) {
          if (v === null) delete stored[k];
          else stored[k] = v;
        }
        return { ok: true, payload: { prefs: { ...stored } } };
      }
      return { ok: true, payload: {} };
    }),
    on: (event: string, listener: Listener) => {
      let set = listeners.get(event);
      if (!set) {
        set = new Set();
        listeners.set(event, set);
      }
      set.add(listener);
      return () => {
        set?.delete(listener);
      };
    },
  };
  const emit = (event: string, payload: unknown) => {
    for (const listener of listeners.get(event) ?? []) {
      listener(payload);
    }
  };
  return { gateway: gateway as unknown as GatewayClient, requests, emit, stored };
}

let activeGateways: GatewayClient[] = [];

function trackGateway(initialPrefs: Record<string, unknown> = {}) {
  const fake = makeFakeGateway(initialPrefs);
  activeGateways.push(fake.gateway);
  return fake;
}

function Where() {
  const location = useLocation();
  return <output data-testid="where">{location.pathname}</output>;
}

beforeEach(() => {
  activeGateways = [];
  mocks.startChat.mockReset().mockResolvedValue(undefined);
  mocks.toastError.mockReset();
  mocks.gatewayStatus = "connected";
  mocks.readiness.hasModels = true;
});

afterEach(() => {
  cleanup();
  for (const gw of activeGateways) {
    clearStarterChatLaunches(gw);
    clearUiPrefsCache(gw);
  }
});

describe("starter chats definitions and guards", () => {
  it("lists all ten fixed lines and second lines in the agreed order with no em dashes", () => {
    expect(STARTER_CHATS.map((item) => [item.id, item.title, item.subtitle, item.iconRef])).toEqual([
      ["check-email", "Check my email please", "See what needs a reply", "lucide:mail"],
      ["learn-business", "Find out about my business", "So I can help you better", "lucide:briefcase"],
      ["create-website", "Create a website for me", "Pick a look, then we build it", "lucide:globe"],
      ["research-competition", "Research my competition", "Who they are and what they do", "lucide:search"],
      ["repeating-job", "Take a repeating job off my hands", "Tell me what you do every week", "lucide:repeat"],
      ["tidy-notes", "Tidy up my messy notes", "Paste them or add a file", "lucide:file-text"],
      ["optimize-computer", "Speed up and optimize my computer", "Find out what slows it down", "lucide:monitor"],
      ["organize-files", "Organize my files", "On your computer or your drive", "lucide:folder"],
      ["accounts-tax", "Do my accounts and tax", "Start with a pile of receipts", "lucide:calculator"],
      ["what-you-can-do", "Show me what you can do", "A few ideas that fit you", "lucide:sparkles"],
    ]);
    for (const item of STARTER_CHATS) {
      expect(item.title).not.toContain("\u2014");
      expect(item.subtitle).not.toContain("\u2014");
    }
  });

  it("pins four existing skills and the three starter texts, and leaves the other four unpinned", () => {
    const pinned = STARTER_CHATS.map((item) => [item.id, item.skills ?? []]);
    expect(pinned).toEqual([
      ["check-email", []],
      ["learn-business", []],
      ["create-website", ["website-builder", "starter-create-website"]],
      ["research-competition", ["deep-research-pro"]],
      ["repeating-job", ["work-router"]],
      ["tidy-notes", []],
      ["optimize-computer", ["starter-optimize-computer"]],
      ["organize-files", []],
      ["accounts-tax", ["starter-accounts-tax"]],
      ["what-you-can-do", ["things-we-can-do"]],
    ]);

    for (const item of STARTER_CHATS) {
      for (const skill of item.skills ?? []) {
        // A starter's own text is a hidden child skill (skill-data): pinned by name, never searched.
        const starterText = skill.startsWith("starter-");
        const tree = starterText ? "skill-data" : "skills";
        const body = fs.readFileSync(path.resolve(__dirname, "../../../runtime/assets", tree, skill, "SKILL.md"), "utf8");
        expect(body, skill).toMatch(new RegExp(`^---\\nname: ${skill}\\n`));
        if (starterText) expect(body, skill).toMatch(/\ndisable-model-invocation: true\n/);
      }
    }
    const websiteStarter = fs.readFileSync(
      path.resolve(__dirname, "../../../runtime/assets/skill-data/starter-create-website/SKILL.md"),
      "utf8",
    );
    expect(websiteStarter.replace(/^---[\s\S]*?---\n+/, "").trim()).toBe(
      "Show the style cards and wait for their pick before building anything.",
    );
  });

  it("registers every starter icon in both UI PROJECT_ICON_OPTIONS and runtime PROJECT_LOCAL_ICON_NAMES", () => {
    const uiNames = new Set(PROJECT_ICON_OPTIONS.map((option) => option.name));
    const runtimeTypes = fs.readFileSync(
      path.resolve(__dirname, "../../../runtime/src/projects/types.ts"),
      "utf8",
    );
    for (const item of STARTER_CHATS) {
      expect(item.iconRef.startsWith("lucide:")).toBe(true);
      const name = item.iconRef.slice("lucide:".length);
      expect(uiNames.has(name), `UI icon ${name}`).toBe(true);
      expect(getProjectIconOption(name).name).toBe(name);
      expect(name).not.toBe(DEFAULT_PROJECT_ICON_NAME);
      expect(runtimeTypes, `runtime icon ${name}`).toContain(`"${name}"`);
    }
  });

  it("coerces absent or malformed prefs to off and union-merges concurrent updates", () => {
    expect(coerceStarterChatsPref(undefined)).toEqual(DISABLED_STARTER_CHATS_PREF);
    expect(coerceStarterChatsPref(null)).toEqual(DISABLED_STARTER_CHATS_PREF);
    expect(coerceStarterChatsPref({ v: 1, enabled: false, used: ["check-email"], dismissed: false })).toEqual(
      DISABLED_STARTER_CHATS_PREF,
    );
    expect(
      coerceStarterChatsPref({
        v: 1,
        enabled: true,
        used: ["check-email", "unknown-id", "check-email", "organize-files"],
        dismissed: false,
      }),
    ).toEqual({
      v: 1,
      enabled: true,
      used: ["check-email", "organize-files"],
      dismissed: false,
    });

    const merged = mergeStarterChatsPref(
      { v: 1, enabled: true, used: ["check-email"], dismissed: false },
      { v: 1, enabled: true, used: ["create-website", "check-email"], dismissed: true },
    );
    expect(merged).toEqual({
      v: 1,
      enabled: true,
      used: ["check-email", "create-website"],
      dismissed: true,
    });
    expect(remainingStarterChats(merged)).toEqual([]);
  });

  it("shows only for default My chats or All with main/all agents, and hides under filters, sidekick, picker or selection", () => {
    expect(
      showsStarterChatsForScope({ filter: DEFAULT_SIDEBAR_FILTER, agentId: null }),
    ).toBe(true);
    expect(
      showsStarterChatsForScope({ filter: DEFAULT_SIDEBAR_FILTER, agentId: "main" }),
    ).toBe(true);
    expect(
      showsStarterChatsForScope({ filter: { chats: "all", status: "unread" }, agentId: null }),
    ).toBe(true);

    expect(
      showsStarterChatsForScope({ filter: DEFAULT_SIDEBAR_FILTER, agentId: "writer" }),
    ).toBe(false);
    expect(
      showsStarterChatsForScope({ filter: { chats: "participated", status: "unread" }, agentId: null }),
    ).toBe(false);
    expect(
      showsStarterChatsForScope({ filter: { chats: "participated", status: "read" }, agentId: null }),
    ).toBe(false);
    for (const chats of ["lead", "helpers", "scheduled", "flow", "api"] as const) {
      expect(
        showsStarterChatsForScope({ filter: { chats, status: "any" }, agentId: null }),
        chats,
      ).toBe(false);
    }
    expect(
      showsStarterChatsForScope({ sidekick: true, filter: DEFAULT_SIDEBAR_FILTER, agentId: null }),
    ).toBe(false);
    expect(
      showsStarterChatsForScope({ selectionMode: true, filter: DEFAULT_SIDEBAR_FILTER, agentId: null }),
    ).toBe(false);
    expect(
      showsStarterChatsForScope({ pickingAgent: true, filter: DEFAULT_SIDEBAR_FILTER, agentId: null }),
    ).toBe(false);
  });
});

describe("useStarterChats", () => {
  it("stays hidden when sidebar.starterChats is absent (already-running install)", async () => {
    const fake = trackGateway({});
    const wrapper = ({ children }: { children: ReactNode }) => (
      <GatewayContext.Provider value={fake.gateway}>{children}</GatewayContext.Provider>
    );
    const { result } = renderHook(() => useStarterChats(), { wrapper });
    await waitFor(() => expect(result.current.ready).toBe(true));
    expect(result.current.items).toEqual([]);
  });

  it("loads all ten items, marks one used in-tab and via ui.prefs.set, syncs remote updates, and dismisses", async () => {
    const fake = trackGateway({
      [STARTER_CHATS_PREFS_KEY]: { v: 1, enabled: true, used: [], dismissed: false },
    });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <GatewayContext.Provider value={fake.gateway}>{children}</GatewayContext.Provider>
    );
    const { result } = renderHook(() => useStarterChats(), { wrapper });
    await waitFor(() => expect(result.current.items).toHaveLength(10));

    act(() => {
      markStarterChatUsed(fake.gateway, "check-email");
    });
    expect(result.current.items.map((item) => item.id)).not.toContain("check-email");
    expect(result.current.items).toHaveLength(9);

    const setCall = fake.requests.find((r) => r.method === "ui.prefs.set");
    expect(setCall?.params).toEqual(
      expect.objectContaining({
        prefs: {
          [STARTER_CHATS_PREFS_KEY]: {
            v: 1,
            enabled: true,
            used: ["check-email"],
            dismissed: false,
          },
        },
        sourceId: expect.any(String),
      }),
    );

    // Another tab marks a different line used without yet seeing "check-email": union keeps both.
    act(() => {
      fake.emit("ui.prefs.updated", {
        sourceId: "other-tab",
        prefs: {
          [STARTER_CHATS_PREFS_KEY]: {
            v: 1,
            enabled: true,
            used: ["create-website"],
            dismissed: false,
          },
        },
      });
    });
    expect(result.current.items).toHaveLength(8);
    expect(result.current.items.map((item) => item.id)).not.toContain("check-email");
    expect(result.current.items.map((item) => item.id)).not.toContain("create-website");

    // Dismiss hides all remaining items and persists dismissed: true.
    act(() => {
      dismissStarterChats(fake.gateway);
    });
    expect(result.current.items).toEqual([]);
    expect(fake.stored[STARTER_CHATS_PREFS_KEY]).toEqual({
      v: 1,
      enabled: true,
      used: ["check-email", "create-website"],
      dismissed: true,
    });
  });

  it("stops returning items once all ten have been used", async () => {
    const fake = trackGateway({
      [STARTER_CHATS_PREFS_KEY]: {
        v: 1,
        enabled: true,
        used: STARTER_CHATS.map((item) => item.id),
        dismissed: false,
      },
    });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <GatewayContext.Provider value={fake.gateway}>{children}</GatewayContext.Provider>
    );
    const { result } = renderHook(() => useStarterChats(), { wrapper });
    await waitFor(() => expect(result.current.ready).toBe(true));
    expect(result.current.items).toEqual([]);
  });

  it("forces its first load when uiPrefsCache was warmed with {} during setup before onboarding_complete wrote", async () => {
    const fake = trackGateway({});
    // ChatTextSizeSync / PanelsSideSync above BootstrapGate warm uiPrefsCache with {} for 30s before setup finishes.
    await loadUiPrefs(fake.gateway);
    expect(fake.requests.filter((r) => r.method === "ui.prefs.get")).toHaveLength(1);

    // onboarding_complete writes sidebar.starterChats while Sidebar is still unmounted behind BootstrapGate.
    fake.stored[STARTER_CHATS_PREFS_KEY] = { v: 1, enabled: true, used: [], dismissed: false };

    const wrapper = ({ children }: { children: ReactNode }) => (
      <GatewayContext.Provider value={fake.gateway}>{children}</GatewayContext.Provider>
    );
    const { result } = renderHook(() => useStarterChats(), { wrapper });
    await waitFor(() => expect(result.current.items).toHaveLength(10));
    expect(fake.requests.filter((r) => r.method === "ui.prefs.get")).toHaveLength(2);
  });
});

describe("StarterChatsSection", () => {
  function renderSection(
    props: Partial<StarterChatsSectionProps> = {},
    gateway?: GatewayClient,
  ) {
    const gw = gateway ?? trackGateway().gateway;
    const onDismiss = props.onDismiss ?? vi.fn();
    const onNavigate = props.onNavigate ?? vi.fn();
    const view = render(
      <GatewayContext.Provider value={gw}>
        <MemoryRouter initialEntries={["/chat"]}>
          <Routes>
            <Route
              path="/chat"
              element={
                <StarterChatsSection
                  items={STARTER_CHATS}
                  projectScopeReady={true}
                  onDismiss={onDismiss}
                  onNavigate={onNavigate}
                  {...props}
                />
              }
            />
            <Route path="*" element={<Where />} />
          </Routes>
        </MemoryRouter>
      </GatewayContext.Provider>,
    );
    return { ...view, gateway: gw, onDismiss, onNavigate };
  }

  it("renders Things to try, dismiss button with 44px touch reach, and two-line rows with icons", () => {
    const { container, onDismiss } = renderSection();
    expect(screen.getByText("Things to try")).toBeInTheDocument();
    expect(container.querySelectorAll("[data-sidebar-starter-row]")).toHaveLength(10);
    expect(container.querySelectorAll("[data-entry-picture='icon']")).toHaveLength(10);
    expect(screen.getByText("See what needs a reply")).toBeInTheDocument();

    const dismissButton = screen.getByRole("button", { name: "Hide starter suggestions" });
    const touchReach = dismissButton.querySelector("[data-shell-touch-reach]");
    expect(touchReach).toHaveAttribute("aria-hidden", "true");
    expect(touchReach?.className).toContain("-inset-3");
    expect(touchReach?.className).toContain("[@media(pointer:coarse)]:block");
    expect(touchReach?.className).not.toContain("-inset-1.5");

    fireEvent.click(dismissButton);
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it("renders compact one-line rows without icons or subtitles when oneLine is set", () => {
    const { container } = renderSection({ oneLine: true });
    const rows = container.querySelectorAll<HTMLButtonElement>("[data-sidebar-starter-row]");
    expect(rows).toHaveLength(10);
    expect(rows[0]).toHaveClass(COARSE_ROW);
    expect(container.querySelectorAll("[data-entry-picture]")).toHaveLength(0);
    expect(screen.queryByText("See what needs a reply")).toBeNull();
  });

  it("starts a chat with the fixed line alone, icon ref, exact skills and project scope, and closes the drawer", async () => {
    const { onNavigate } = renderSection({ projectId: "proj-1" });
    fireEvent.click(screen.getByRole("button", { name: /Check my email please/ }));
    await waitFor(() => expect(mocks.startChat).toHaveBeenCalledTimes(1));
    expect(mocks.startChat).toHaveBeenCalledWith({
      prompt: "Check my email please",
      agentId: "main",
      projectId: "proj-1",
      starterId: "check-email",
      picture: "lucide:mail",
    });
    expect(onNavigate).toHaveBeenCalledTimes(1);

    mocks.startChat.mockClear();
    fireEvent.click(screen.getByRole("button", { name: /Create a website for me/ }));
    await waitFor(() => expect(mocks.startChat).toHaveBeenCalledTimes(1));
    expect(mocks.startChat).toHaveBeenCalledWith({
      prompt: "Create a website for me",
      agentId: "main",
      projectId: "proj-1",
      skills: ["website-builder", "starter-create-website"],
      starterId: "create-website",
      picture: "lucide:globe",
    });
  });

  it("omits projectId under All projects and keeps a clicked line unpressable until accepted or refused", async () => {
    let finish!: () => void;
    mocks.startChat.mockReturnValueOnce(new Promise<void>((resolve) => { finish = resolve; }));
    const { gateway } = renderSection({ projectId: undefined });

    const emailButton = screen.getByRole("button", { name: /Check my email please/ });
    const siteButton = screen.getByRole("button", { name: /Create a website for me/ });
    fireEvent.click(emailButton);
    await waitFor(() => expect(emailButton).toBeDisabled());
    expect(siteButton).toBeDisabled();
    fireEvent.click(emailButton);
    fireEvent.click(siteButton);
    expect(mocks.startChat).toHaveBeenCalledTimes(1);
    expect(mocks.startChat).toHaveBeenCalledWith({
      prompt: "Check my email please",
      agentId: "main",
      projectId: undefined,
      starterId: "check-email",
      picture: "lucide:mail",
    });

    // startChat resolved on navigation, before the first send is accepted:
    // the clicked line must STAY unpressable so a second click cannot open a second chat.
    await act(async () => finish());
    expect(emailButton).toBeDisabled();
    expect(emailButton).toHaveAttribute("aria-busy", "true");
    fireEvent.click(emailButton);
    expect(mocks.startChat).toHaveBeenCalledTimes(1);

    // Once the send is refused, the line becomes pressable again.
    act(() => endStarterChatLaunch(gateway, "check-email"));
    await waitFor(() => expect(emailButton).toBeEnabled());
  });

  it("releases a clicked line automatically after STARTER_CHAT_LAUNCH_TTL_MS if no send ever settles", async () => {
    vi.useFakeTimers();
    try {
      const { gateway } = renderSection({ projectId: undefined });
      const emailButton = screen.getByRole("button", { name: /Check my email please/ });
      fireEvent.click(emailButton);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(emailButton).toBeDisabled();
      expect(mocks.startChat).toHaveBeenCalledTimes(1);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(STARTER_CHAT_LAUNCH_TTL_MS - 1);
      });
      expect(emailButton).toBeDisabled();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
      });
      expect(emailButton).toBeEnabled();
      clearStarterChatLaunches(gateway);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the line and shows a toast when disconnected, when no AI account is configured, or when startChat rejects", async () => {
    mocks.gatewayStatus = "disconnected";
    const { onNavigate } = renderSection();
    fireEvent.click(screen.getByRole("button", { name: /Check my email please/ }));
    expect(mocks.startChat).not.toHaveBeenCalled();
    expect(mocks.toastError).toHaveBeenCalledWith("Not connected to Arc yet. Try again in a moment.");
    expect(onNavigate).not.toHaveBeenCalled();

    cleanup();
    mocks.toastError.mockClear();
    mocks.gatewayStatus = "connected";
    mocks.readiness.hasModels = false;
    const noAccount = renderSection();
    fireEvent.click(screen.getByRole("button", { name: /Check my email please/ }));
    expect(mocks.startChat).not.toHaveBeenCalled();
    expect(mocks.toastError).toHaveBeenCalledWith(
      "Connect an AI account first to try this.",
      expect.objectContaining({
        action: expect.objectContaining({ label: "Accounts", onClick: expect.any(Function) }),
      }),
    );
    const toastOptions = mocks.toastError.mock.calls[0]?.[1] as { action: { onClick: () => void } };
    act(() => {
      toastOptions.action.onClick();
    });
    expect(screen.getByTestId("where")).toHaveTextContent("/admin/accounts");
    expect(noAccount.onNavigate).toHaveBeenCalledTimes(1);

    cleanup();
    mocks.toastError.mockClear();
    mocks.readiness.hasModels = true;
    mocks.startChat.mockRejectedValueOnce(new Error("project_archived"));
    const failed = renderSection();
    fireEvent.click(screen.getByRole("button", { name: /Check my email please/ }));
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith("project_archived"));
    expect(failed.onNavigate).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: /Check my email please/ })).toBeEnabled();
  });

  it("is wired into SidebarRecentChats and Index kickoff acceptance", () => {
    const sidebarSource = fs.readFileSync("src/components/sidebar/recent-chats/SidebarRecentChats.tsx", "utf8");
    expect(sidebarSource).toContain("StarterChatsSection");
    expect(sidebarSource).toContain("showsStarterChatsForScope");

    const indexSource = fs.readFileSync("src/pages/Index.tsx", "utf8");
    expect(indexSource).toContain("markStarterChatUsed");
    expect(indexSource).toContain("endStarterChatLaunch");
    expect(indexSource).toContain("setChatPicture");
    expect(indexSource).toContain("onAccepted");
    expect(indexSource).toContain("onRefused");
  });
});
