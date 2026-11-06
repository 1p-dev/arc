/** @vitest-environment jsdom */

import { readFileSync } from "node:fs";
import type { ReactNode } from "react";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { Radio, Sun } from "lucide-react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GatewayContext } from "@/gateway/store";
import { setPanelsOpen } from "@/lib/panels-open-store";

/**
 * The floating status corner (private-repo/1p/plans/ui-shell/, rulings 9 to 11, B16 to
 * B22, B31 to B33). The widget registry (the built-ins, their defaults, and
 * registerCornerWidget for an agent's own), the `shell.corner` ui.prefs round
 * trip through uiPrefsCache (coercion against the live registry, the write
 * shape with a per-tab sourceId, another tab's change adopted and the tab's
 * own echo ignored, reset, the localStorage mirror), and the corner itself:
 * the readouts in one pill, the icon widgets as round controls, the chevron
 * menu to the mock's geometry, the width it reports to the page column, the
 * bell that is always on (B35), and the route rule that leaves only the bell
 * away from chat (B33).
 *
 * The status controls are stubbed: each has its own tests, and here only
 * their presence and the variant they were handed matter. The gateway is the
 * hand-rolled client chat-folders.test.tsx uses, through the real
 * GatewayContext.
 */
const stubs = vi.hoisted(() => ({
  isMobile: false,
  resources: { data: null as unknown },
  usage: { data: null as unknown, loading: false, error: null as string | null, refetch: vi.fn() },
  usageCalls: [] as Array<{ start?: string; end?: string; enabled: boolean }>,
}));

vi.mock("@/components/OperatorInbox", () => ({
  default: ({ variant }: { variant?: string }) => (
    <button type="button" data-testid="item-bell" data-variant={variant}>bell</button>
  ),
}));
vi.mock("@/components/notes/NotesButton", () => ({
  NotesButton: ({ variant }: { variant?: string }) => (
    <button type="button" data-testid="item-notes" data-variant={variant}>notes</button>
  ),
}));
vi.mock("@/components/system-resources/SystemResourcesChip", () => ({
  SystemResourcesChip: ({ variant, activeJobs, scheduledTasks }: { variant?: string; activeJobs: number; scheduledTasks: number }) => (
    <button
      type="button"
      data-testid="item-resources"
      data-variant={variant}
      data-active-jobs={activeJobs}
      data-scheduled-tasks={scheduledTasks}
    >
      resources
    </button>
  ),
  compactBytes: (bytes: number) => `${Math.round(bytes / 1024 ** 2)}M`,
  segmentBytes: (bytes: number) => `${Math.round(bytes / 1024 ** 2)} MB`,
}));
vi.mock("@/components/shell/provider-status/ProviderStatusIndicator", () => ({
  ProviderStatusIndicator: ({ variant }: { variant?: string }) => (
    <button type="button" data-testid="item-providers" data-variant={variant}>providers</button>
  ),
}));
vi.mock("@/monitors/hooks", () => ({
  useSystemResources: () => stubs.resources,
}));
vi.mock("@/hooks/use-mobile", () => ({
  useIsMobile: () => stubs.isMobile,
}));
vi.mock("@/gateway/jobsApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/jobsApi")>()),
  useUsageData: (start?: string, end?: string, enabled = true) => {
    stubs.usageCalls.push({ start, end, enabled });
    return enabled ? stubs.usage : { data: null, loading: false, error: null, refetch: vi.fn() };
  },
}));

import { ShellCorner } from "@/components/shell/ShellCorner";
import {
  ACTIVE_AGENTS_ROUTE,
  ACTIVE_JOBS_ROUTE,
  CORNER_WIDGETS,
  DEFAULT_ITEMS,
  SCHEDULED_ROUTE,
  SHOWS_WHILE_ACTIVE_HINT,
  findCornerWidget,
  isCornerWidgetDormant,
  isCornerWidgetKey,
  listCornerWidgets,
  orderCornerWidgets,
  registerCornerWidget,
  subscribeCornerWidgets,
  type CornerWidget,
} from "@/components/shell/corner-items";
import { ActiveJobsCount, CORNER_PILL_CLASS, CORNER_SEGMENT_CLASS } from "@/components/shell/corner-segments";
import {
  SHELL_CORNER_PREFS_KEY,
  SHELL_CORNER_STORAGE_KEY,
  coerceShellCornerItems,
  isFullCornerRoute,
  useCornerWidgets,
  useShellCorner,
} from "@/components/shell/useShellCorner";

/** The built-ins in the mock's order; the bell is not one (B35). */
const ALL = ["running", "tokens", "providers", "resources", "jobs", "scheduled", "notes"];
/** The menu's order: provider status first, the rest in the mock's order (B74). */
const MENU = ["providers", "running", "tokens", "resources", "jobs", "scheduled", "notes"];
const DEFAULTS = ["running", "providers", "resources", "jobs"];

function permutations<T>(items: readonly T[]): T[][] {
  if (items.length <= 1) return [items.slice()];
  return items.flatMap((item, index) =>
    permutations([...items.slice(0, index), ...items.slice(index + 1)]).map((rest) => [item, ...rest]),
  );
}

/** An agent's readout and icon widgets, the shape a later registration takes. */
const weather: CornerWidget = {
  key: "weather",
  label: "Weather",
  kind: "readout",
  icon: Sun,
  origin: "agent",
  render: () => <button type="button" data-testid="item-weather" className={CORNER_SEGMENT_CLASS}>21°</button>,
  preview: () => "21° clear",
};
const radio: CornerWidget = {
  key: "radio",
  label: "Radio",
  kind: "icon",
  icon: Radio,
  origin: "agent",
  render: () => <button type="button" data-testid="item-radio">radio</button>,
};

class MockGatewayClient {
  status = "connected";
  error: string | null = null;
  prefs: Record<string, unknown>;
  eventHandlers = new Map<string, Set<(payload: unknown) => void>>();

  constructor(prefs: Record<string, unknown> = {}, status = "connected") {
    this.prefs = prefs;
    this.status = status;
  }

  request = vi.fn(async (method: string, params?: Record<string, unknown>) => {
    if (method === "ui.prefs.get") return { ok: true, payload: { prefs: { ...this.prefs } } };
    if (method === "ui.prefs.set") {
      Object.assign(this.prefs, (params?.prefs as Record<string, unknown>) ?? {});
      return { ok: true, payload: { prefs: { ...this.prefs } } };
    }
    return { ok: true, payload: {} };
  });

  onStatus() {
    return () => undefined;
  }

  on(event: string, handler: (payload: unknown) => void) {
    const handlers = this.eventHandlers.get(event) ?? new Set();
    handlers.add(handler);
    this.eventHandlers.set(event, handlers);
    return () => handlers.delete(handler);
  }

  emit(event: string, payload: unknown) {
    for (const handler of this.eventHandlers.get(event) ?? []) handler(payload);
  }

  /** The params of the last ui.prefs.set this client was asked for. */
  lastWrite(): { prefs: Record<string, unknown>; sourceId?: string } | null {
    const writes = this.request.mock.calls.filter(([method]) => method === "ui.prefs.set");
    const last = writes[writes.length - 1];
    return last ? (last[1] as { prefs: Record<string, unknown>; sourceId?: string }) : null;
  }
}

function wrapperFor(gateway: MockGatewayClient, path = "/") {
  return function Wrapper({ children }: { children: ReactNode }) {
    return (
      <GatewayContext.Provider value={gateway as never}>
        <MemoryRouter initialEntries={[path]}>{children}</MemoryRouter>
      </GatewayContext.Provider>
    );
  };
}

function renderCorner(
  gateway: MockGatewayClient,
  { path = "/", extra, activeJobs = 3, scheduledTasks = 2, onSearch }: { path?: string; extra?: ReactNode; activeJobs?: number; scheduledTasks?: number; onSearch?: () => void } = {},
) {
  const Wrapper = wrapperFor(gateway, path);
  return render(
    <Wrapper>
      <div data-shell-page-column>
        <ShellCorner activeJobs={activeJobs} scheduledTasks={scheduledTasks} {...(onSearch ? { onSearch } : {})} />
      </div>
      {extra}
    </Wrapper>,
  );
}

let probe = { pathname: "", search: "" };
function LocationProbe() {
  const location = useLocation();
  probe = { pathname: location.pathname, search: location.search };
  return null;
}

/** Wait until the tab's ui.prefs.get has been answered and applied. */
async function settle(gateway: MockGatewayClient) {
  await waitFor(() => expect(gateway.request).toHaveBeenCalledWith("ui.prefs.get", {}));
  await act(async () => {
    await Promise.all(gateway.request.mock.results.map((result) => result.value));
  });
}

function mirror(): unknown {
  const raw = localStorage.getItem(SHELL_CORNER_STORAGE_KEY);
  return raw === null ? null : JSON.parse(raw);
}

// Queried by attribute: once the menu is open, Radix hides the rest of the
// page from the accessibility tree and a role query no longer finds it.
const root = () => document.querySelector<HTMLElement>("[data-shell-corner-root]");
const pill = () => document.querySelector<HTMLElement>("[data-shell-corner-pill]");
const chevron = () => document.querySelector<HTMLButtonElement>("[data-shell-corner-chevron]")!;

function openMenu() {
  // jsdom has no PointerEvent, so the trigger opens from the keyboard, which
  // Radix handles the same way.
  fireEvent.keyDown(chevron(), { key: "Enter" });
  return screen.getByRole("menu");
}

/** The widgets rendered in the corner, in DOM order, by their stub test ids or segment text. */
function renderedOrder(): string[] {
  return Array.from(root()!.querySelectorAll<HTMLElement>("[data-testid^='item-']")).map((el) => el.dataset.testid!);
}

/** The corner's direct children, in order: a stub by its test id, a built-in round form by its key, the chevron. */
function cornerRow(): string[] {
  return Array.from(root()!.children).map((el) => {
    const node = el as HTMLElement;
    if (node.dataset.testid) return node.dataset.testid;
    if (node.dataset.shellCornerRound) return `round-${node.dataset.shellCornerRound}`;
    if (node.hasAttribute("data-shell-corner-chevron")) return "chevron";
    return node.tagName.toLowerCase();
  });
}

const jobsRound = () => document.querySelector<HTMLButtonElement>("[data-shell-corner-round='jobs']");

const unregister: Array<() => void> = [];
function registerForTest(widget: CornerWidget) {
  const off = registerCornerWidget(widget);
  unregister.push(off);
  return off;
}

beforeEach(() => {
  localStorage.clear();
  stubs.isMobile = false;
  probe = { pathname: "", search: "" };
  stubs.usageCalls.length = 0;
  stubs.resources.data = {
    available: true,
    agentsRunning: 4,
    snapshot: { memory: { workingSetBytes: 760_000_000, fraction: 0.38 } },
  };
  stubs.usage.data = { totals: { totalTokens: 1_234_000 } };
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  for (const off of unregister.splice(0)) off();
});

describe("the registry", () => {
  it("lists the built-ins in the mock's order, readouts then icons, with the mock's labels, and no bell (B35)", () => {
    expect(CORNER_WIDGETS.map((widget) => widget.key)).toEqual(ALL);
    expect(CORNER_WIDGETS.map((widget) => widget.kind)).toEqual([
      "readout", "readout", "readout", "readout", "readout", "readout", "icon",
    ]);
    expect(CORNER_WIDGETS.map((widget) => widget.label)).toEqual([
      "Running agents", "Token usage", "Provider status", "Resources", "Jobs", "Scheduled", "Notes",
    ]);
    expect(isCornerWidgetKey("bell")).toBe(false);
    for (const widget of CORNER_WIDGETS) {
      expect(widget.origin, widget.key).toBe("builtin");
      expect(typeof widget.icon, widget.key).not.toBe("undefined");
      expect(typeof widget.render, widget.key).toBe("function");
    }
    expect(listCornerWidgets()).toEqual(CORNER_WIDGETS);
    expect(findCornerWidget("tokens")?.label).toBe("Token usage");
    expect(findCornerWidget("nope")).toBeUndefined();
  });

  it("turns on running agents, provider status, resources and jobs by default (B44); the bell is not a choice (B35)", () => {
    expect(DEFAULT_ITEMS).toEqual(DEFAULTS);
    for (const key of ["tokens", "scheduled", "notes", "bell"]) expect(DEFAULT_ITEMS, key).not.toContain(key);
  });

  it("shows running agents and jobs only while active, and every other built-in always (B43)", () => {
    const ctx = { agentsRunning: 0, tokensToday: 0, memory: null, activeJobs: 0, scheduledTasks: 0 };
    for (const widget of CORNER_WIDGETS) {
      if (widget.key === "running" || widget.key === "jobs") {
        expect(widget.visibility, widget.key).toBe("whenActive");
        expect(typeof widget.isActive, widget.key).toBe("function");
      } else {
        expect(widget.visibility ?? "always", widget.key).toBe("always");
      }
    }
    const running = findCornerWidget("running")!;
    const jobs = findCornerWidget("jobs")!;
    expect(isCornerWidgetDormant(running, ctx)).toBe(true);
    expect(isCornerWidgetDormant(running, { ...ctx, agentsRunning: null })).toBe(true);
    expect(isCornerWidgetDormant(running, { ...ctx, agentsRunning: 2 })).toBe(false);
    expect(isCornerWidgetDormant(jobs, ctx)).toBe(true);
    expect(isCornerWidgetDormant(jobs, { ...ctx, activeJobs: 1 })).toBe(false);
    for (const key of ["tokens", "providers", "resources", "scheduled", "notes"]) {
      expect(isCornerWidgetDormant(findCornerWidget(key)!, ctx), key).toBe(false);
    }
  });

  it("gives provider status, resources and jobs a round form for the phone, and no other built-in (A6, B68)", () => {
    expect(CORNER_WIDGETS.filter((widget) => widget.renderRound).map((widget) => widget.key)).toEqual(["providers", "resources", "jobs"]);
  });

  it("orders provider status first whatever order the widgets come in, the rest where they were (B74)", () => {
    const pool = ["providers", "running", "resources", "jobs", "notes"].map((key) => findCornerWidget(key)!);
    for (const arrival of [...permutations(pool), [...pool, weather], [weather, radio, ...pool.slice().reverse()]]) {
      const keys = arrival.map((widget) => widget.key);
      const ordered = orderCornerWidgets(arrival).map((widget) => widget.key);
      expect(ordered, keys.join(",")).toEqual(["providers", ...keys.filter((key) => key !== "providers")]);
    }
    // Without provider status the order is left exactly as it came.
    const rest = [weather, findCornerWidget("jobs")!, findCornerWidget("running")!];
    expect(orderCornerWidgets(rest)).toEqual(rest);
    // The registry itself keeps the mock's order; the rule is for display.
    expect(listCornerWidgets().map((widget) => widget.key)).toEqual(ALL);
  });

  it("registerCornerWidget adds an agent's widget after the built-ins and tells subscribers", () => {
    const listener = vi.fn();
    const stop = subscribeCornerWidgets(listener);
    const off = registerForTest(weather);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listCornerWidgets().map((widget) => widget.key)).toEqual([...ALL, "weather"]);
    expect(isCornerWidgetKey("weather")).toBe(true);
    // The same key again replaces it in place rather than adding a second row.
    const warmer = { ...weather, label: "Weather (warm)" };
    registerForTest(warmer);
    expect(listCornerWidgets().filter((widget) => widget.key === "weather")).toHaveLength(1);
    expect(findCornerWidget("weather")?.label).toBe("Weather (warm)");
    // Removing the earlier object, now replaced, changes nothing.
    off();
    expect(isCornerWidgetKey("weather")).toBe(true);
    stop();
  });

  it("refuses a widget without a key or with a built-in's key", () => {
    expect(() => registerCornerWidget({ ...weather, key: "" })).toThrow(/key/);
    expect(() => registerCornerWidget({ ...weather, key: "notes" })).toThrow(/built-in/);
    expect(listCornerWidgets().map((widget) => widget.key)).toEqual(ALL);
  });

  it("accepts an agent's visibility rule, and refuses one it cannot apply (B43)", () => {
    registerForTest({ ...weather, visibility: "whenActive", isActive: () => true });
    expect(findCornerWidget("weather")?.visibility).toBe("whenActive");
    registerForTest({ ...radio, visibility: "always" });
    expect(findCornerWidget("radio")?.visibility).toBe("always");
    // "whenActive" with nothing to ask, or a rule the corner does not know.
    expect(() => registerCornerWidget({ ...weather, key: "w2", visibility: "whenActive" })).toThrow(/isActive/);
    expect(() => registerCornerWidget({ ...weather, key: "w3", visibility: "sometimes" as never })).toThrow(/visibility/);
    expect(isCornerWidgetKey("w2")).toBe(false);
    expect(isCornerWidgetKey("w3")).toBe(false);
    // An isActive that throws reads as idle rather than taking the corner down.
    const ctx = { agentsRunning: 1, tokensToday: 1, memory: null, activeJobs: 1, scheduledTasks: 1 };
    expect(isCornerWidgetDormant({ ...weather, visibility: "whenActive", isActive: () => { throw new Error("boom"); } }, ctx)).toBe(true);
  });

  it("the unregister function removes the widget and tells subscribers", () => {
    const listener = vi.fn();
    const stop = subscribeCornerWidgets(listener);
    const off = registerCornerWidget(radio);
    off();
    expect(listener).toHaveBeenCalledTimes(2);
    expect(isCornerWidgetKey("radio")).toBe(false);
    off(); // a second call is harmless
    expect(listener).toHaveBeenCalledTimes(2);
    stop();
  });

  it("useCornerWidgets re-renders from the registry", () => {
    const { result } = renderHook(() => useCornerWidgets());
    expect(result.current.map((widget) => widget.key)).toEqual(ALL);
    act(() => { registerForTest(radio); });
    expect(result.current.map((widget) => widget.key)).toEqual([...ALL, "radio"]);
  });
});

describe("coercion of the stored value", () => {
  it("falls back to the defaults for anything that is not an object holding an array", () => {
    for (const bad of [undefined, null, 0, "running", true, ["running"], {}, { items: null }, { items: "running" }, { items: {} }]) {
      expect(coerceShellCornerItems(bad), JSON.stringify(bad)).toEqual(DEFAULTS);
    }
  });

  it("drops unknown keys (the bell among them) and duplicates, keeps the stored order, and keeps an empty array as a choice", () => {
    expect(coerceShellCornerItems({ items: ["notes", "nope", "notes", 3, null, "running", "RUNNING", "jobs", "bell"] })).toEqual(["notes", "running", "jobs"]);
    expect(coerceShellCornerItems({ items: [] })).toEqual([]);
    expect(coerceShellCornerItems({ items: ALL, extra: true })).toEqual(ALL);
  });

  it("keeps a registered widget's key, and drops it again once the widget is gone", () => {
    expect(coerceShellCornerItems({ items: ["weather", "notes"] })).toEqual(["notes"]);
    const off = registerForTest(weather);
    expect(coerceShellCornerItems({ items: ["weather", "notes"] })).toEqual(["weather", "notes"]);
    off();
    expect(coerceShellCornerItems({ items: ["weather", "notes"] })).toEqual(["notes"]);
  });
});

describe("useShellCorner", () => {
  it("paints the defaults, then the stored set once the server answers, and mirrors it", async () => {
    const gateway = new MockGatewayClient({ [SHELL_CORNER_PREFS_KEY]: { items: ["running", "notes"] } });
    const { result } = renderHook(() => useShellCorner(), { wrapper: wrapperFor(gateway) });
    expect(result.current.items).toEqual(DEFAULTS);
    expect(result.current.ready).toBe(false);
    await waitFor(() => expect(result.current.ready).toBe(true));
    expect(result.current.items).toEqual(["running", "notes"]);
    expect(result.current.enabled("notes")).toBe(true);
    expect(result.current.enabled("tokens")).toBe(false);
    expect(mirror()).toEqual({ items: ["running", "notes"] });
    // One read, no write: nothing changed locally.
    expect(gateway.request.mock.calls.filter(([method]) => method === "ui.prefs.set")).toHaveLength(0);
  });

  it("treats a malformed server value as the defaults and an empty array as nothing chosen", async () => {
    const corrupt = new MockGatewayClient({ [SHELL_CORNER_PREFS_KEY]: "nonsense" });
    const a = renderHook(() => useShellCorner(), { wrapper: wrapperFor(corrupt) });
    await waitFor(() => expect(a.result.current.ready).toBe(true));
    expect(a.result.current.items).toEqual(DEFAULTS);

    const empty = new MockGatewayClient({ [SHELL_CORNER_PREFS_KEY]: { items: [] } });
    const b = renderHook(() => useShellCorner(), { wrapper: wrapperFor(empty) });
    await waitFor(() => expect(b.result.current.ready).toBe(true));
    expect(b.result.current.items).toEqual([]);
  });

  it("toggle writes ui.prefs.set with { shell.corner: { items } } and this tab's sourceId", async () => {
    const gateway = new MockGatewayClient();
    const { result } = renderHook(() => useShellCorner(), { wrapper: wrapperFor(gateway) });
    await waitFor(() => expect(result.current.ready).toBe(true));

    act(() => { result.current.toggle("providers"); });
    const without = DEFAULTS.filter((key) => key !== "providers");
    expect(result.current.items).toEqual(without);
    expect(gateway.request).toHaveBeenLastCalledWith("ui.prefs.set", expect.objectContaining({
      prefs: { [SHELL_CORNER_PREFS_KEY]: { items: without } },
      sourceId: expect.any(String),
    }));
    expect(mirror()).toEqual({ items: without });

    // Back on: at its registry position, not at the end.
    act(() => { result.current.toggle("providers"); });
    expect(result.current.items).toEqual(DEFAULTS);
    expect(gateway.lastWrite()?.prefs).toEqual({ [SHELL_CORNER_PREFS_KEY]: { items: DEFAULTS } });

    // An off-by-default readout joins at its registry place; the icon after the readouts.
    act(() => { result.current.toggle("notes"); });
    act(() => { result.current.toggle("tokens"); });
    expect(result.current.items).toEqual(["running", "tokens", "providers", "resources", "jobs", "notes"]);
  });

  it("adopts another tab's ui.prefs.updated, mirrors it, and ignores its own echo", async () => {
    const gateway = new MockGatewayClient();
    const { result } = renderHook(() => useShellCorner(), { wrapper: wrapperFor(gateway) });
    await waitFor(() => expect(result.current.ready).toBe(true));

    act(() => {
      gateway.emit("ui.prefs.updated", {
        prefs: { [SHELL_CORNER_PREFS_KEY]: { items: ["notes", "running"] } },
        sourceId: "another-tab",
      });
    });
    expect(result.current.items).toEqual(["notes", "running"]);
    expect(mirror()).toEqual({ items: ["notes", "running"] });

    // Jobs sits before notes in the registry, so it goes in ahead of it.
    act(() => { result.current.toggle("jobs"); });
    const own = gateway.lastWrite();
    expect(own?.sourceId).toEqual(expect.any(String));
    expect(result.current.items).toEqual(["jobs", "notes", "running"]);

    // The gateway echoes the write back with the same sourceId: nothing moves,
    // even when the echo carries a different value.
    act(() => {
      gateway.emit("ui.prefs.updated", {
        prefs: { [SHELL_CORNER_PREFS_KEY]: { items: ["tokens"] } },
        sourceId: own?.sourceId,
      });
    });
    expect(result.current.items).toEqual(["jobs", "notes", "running"]);

    // An event without the key, or for another key, is not the corner's.
    act(() => { gateway.emit("ui.prefs.updated", { prefs: { "chatFolders:x": { folders: [] } } }); });
    expect(result.current.items).toEqual(["jobs", "notes", "running"]);
  });

  it("a key deleted on the server restores the defaults", async () => {
    const gateway = new MockGatewayClient({ [SHELL_CORNER_PREFS_KEY]: { items: ["notes"] } });
    const { result } = renderHook(() => useShellCorner(), { wrapper: wrapperFor(gateway) });
    await waitFor(() => expect(result.current.items).toEqual(["notes"]));
    act(() => { gateway.emit("ui.prefs.updated", { prefs: { [SHELL_CORNER_PREFS_KEY]: null } }); });
    expect(result.current.items).toEqual(DEFAULTS);
    expect(mirror()).toEqual({ items: DEFAULTS });
  });

  it("reset restores the defaults and writes them", async () => {
    const gateway = new MockGatewayClient({ [SHELL_CORNER_PREFS_KEY]: { items: ["notes"] } });
    const { result } = renderHook(() => useShellCorner(), { wrapper: wrapperFor(gateway) });
    await waitFor(() => expect(result.current.items).toEqual(["notes"]));
    act(() => { result.current.reset(); });
    expect(result.current.items).toEqual(DEFAULTS);
    expect(gateway.lastWrite()).toEqual(expect.objectContaining({
      prefs: { [SHELL_CORNER_PREFS_KEY]: { items: DEFAULTS } },
      sourceId: expect.any(String),
    }));
    expect(mirror()).toEqual({ items: DEFAULTS });
  });

  it("paints from the localStorage mirror before the server has answered", () => {
    localStorage.setItem(SHELL_CORNER_STORAGE_KEY, JSON.stringify({ items: ["notes", "bogus", "notes"] }));
    // Not connected yet: no load runs, so what shows is the mirror alone.
    const gateway = new MockGatewayClient({}, "connecting");
    const { result } = renderHook(() => useShellCorner(), { wrapper: wrapperFor(gateway) });
    expect(result.current.items).toEqual(["notes"]);
    expect(result.current.ready).toBe(false);
    expect(gateway.request).not.toHaveBeenCalled();
  });

  it("ignores a corrupt mirror and survives a refusing storage", async () => {
    localStorage.setItem(SHELL_CORNER_STORAGE_KEY, "{not json");
    const gateway = new MockGatewayClient({}, "connecting");
    const { result } = renderHook(() => useShellCorner(), { wrapper: wrapperFor(gateway) });
    expect(result.current.items).toEqual(DEFAULTS);

    const setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("quota"); });
    try {
      const connected = new MockGatewayClient();
      const { result: live } = renderHook(() => useShellCorner(), { wrapper: wrapperFor(connected) });
      await waitFor(() => expect(live.current.ready).toBe(true));
      act(() => { live.current.toggle("providers"); });
      expect(live.current.items).toEqual(DEFAULTS.filter((key) => key !== "providers"));
      expect(connected.lastWrite()).not.toBeNull();
    } finally {
      setItem.mockRestore();
    }
  });

  it("a load that answers after a local edit does not overwrite it", async () => {
    const gateway = new MockGatewayClient({ [SHELL_CORNER_PREFS_KEY]: { items: ["notes"] } });
    let release: (() => void) | null = null;
    gateway.request.mockImplementation(async (method: string) => {
      if (method === "ui.prefs.get") {
        await new Promise<void>((resolve) => { release = resolve; });
        return { ok: true, payload: { prefs: { ...gateway.prefs } } };
      }
      return { ok: true, payload: {} };
    });
    const { result } = renderHook(() => useShellCorner(), { wrapper: wrapperFor(gateway) });
    await waitFor(() => expect(release).not.toBeNull());
    act(() => { result.current.toggle("providers"); });
    expect(result.current.items).toEqual(DEFAULTS.filter((key) => key !== "providers"));
    await act(async () => { release?.(); await Promise.resolve(); });
    await waitFor(() => expect(result.current.ready).toBe(true));
    expect(result.current.items).toEqual(DEFAULTS.filter((key) => key !== "providers"));
  });
});

describe("ShellCorner", () => {
  it("renders the defaults: the readouts in one pill, then the bell, then the chevron", async () => {
    const gateway = new MockGatewayClient();
    renderCorner(gateway);
    await settle(gateway);

    // The pill is the mock's on the floating row's one surface (.shell-float,
    // B34: h-8, rounded-full, opaque bg-card on the raised tier with the inset
    // backing), hidden while empty; it draws the hairline between its children
    // and rounds and pads its two ends.
    expect(pill()).not.toBeNull();
    expect(pill()!.className).toBe(CORNER_PILL_CLASS);
    for (const cls of [
      "shell-float", "text-xs", "font-medium", "tabular-nums", "empty:hidden",
      // The Hairline (--input, the mock's --hair), not the lighter --border.
      "[&>*+*]:border-l", "[&>*+*]:border-input", "[&>:first-child]:rounded-l-full", "[&>:last-child]:rounded-r-full",
      "[&>:first-child]:[--seg-pl:13px]", "[&>:last-child]:[--seg-pr:13px]",
    ]) {
      expect(CORNER_PILL_CLASS, cls).toContain(cls);
    }
    // The pill and its end segments wear the global squircle, like every other
    // button (operator, 2026-10-16); the dot and the count badge keep their own
    // round class.
    expect(CORNER_PILL_CLASS).not.toContain("corner-shape:round");
    expect(CORNER_PILL_CLASS).not.toContain("border-border");
    expect(CORNER_PILL_CLASS).not.toMatch(/#[0-9a-f]{3}/i);

    // The readouts, each inside the pill: provider status first (B74), then
    // the rest in the stored order, the running segment, resources in its
    // readout variant, then jobs (running agents and jobs are active here:
    // 4 running, 3 jobs).
    const segments = within(pill()!).getAllByRole("button");
    expect(segments.map((segment) => segment.textContent)).toEqual(["providers", "4 running", "resources", "3 active jobs"]);
    // Normal tracking, as the mock's buttons have it.
    const running = segments[1];
    for (const cls of ["gap-[7px]", "pl-[var(--seg-pl,11px)]", "pr-[var(--seg-pr,11px)]", "text-xs", "font-medium", "tabular-nums", "tracking-normal", "hover:bg-accent", "h-full"]) {
      expect(running.className, cls).toContain(cls);
    }
    expect(running.className).toBe(CORNER_SEGMENT_CLASS);
    const dot = running.querySelector("span[aria-hidden]");
    expect(dot?.className).toContain("h-[7px]");
    expect(dot?.className).toContain("w-[7px]");
    expect(dot?.className).toContain("bg-success");
    expect(dot?.className).toContain("shadow-[0_0_0_3px_hsl(var(--success)_/_0.18)]");
    expect(dot?.className).toContain("[corner-shape:round]");
    const dim = screen.getByText("jobs");
    expect(dim.className).toContain("font-normal");
    expect(dim.className).toContain("text-muted-foreground");
    // Token usage is off by default (B44), so its figure is not fetched.
    expect(screen.queryByText("tok")).toBeNull();
    expect(stubs.usageCalls[stubs.usageCalls.length - 1]?.enabled).toBe(false);
    expect(screen.getByTestId("item-providers").dataset.variant).toBe("readout");
    const resources = screen.getByTestId("item-resources");
    expect(resources.dataset.variant).toBe("readout");
    expect(resources.dataset.activeJobs).toBe("3");
    expect(resources.dataset.scheduledTasks).toBe("2");

    // The bell follows the pill as a round control, always (B35); notes,
    // tokens and scheduled are off by default.
    expect(renderedOrder()).toEqual(["item-providers", "item-resources", "item-bell"]);
    // The bell has one form now that the bar's is gone (B1 as overturned).
    expect(screen.getByTestId("item-bell").dataset.variant).toBeUndefined();
    expect(screen.queryByTestId("item-notes")).toBeNull();
    expect(screen.queryByText("scheduled")).toBeNull();
    expect(pill()!.nextElementSibling).toBe(screen.getByTestId("item-bell"));

    const corner = root()!;
    expect(corner.dataset.shellCornerMode).toBe("full");
    expect(corner.className).toContain("gap-2");
    expect(corner.className).toContain("pointer-events-auto");
    expect(corner.className).toContain("overflow-visible");
    // The round controls and the chevron wear the regular squircle edges.
    expect(corner.className).not.toContain("corner-shape:round");

    // The chevron is last: 24px, muted, no surface, a menu trigger that takes
    // the active tone while open.
    const trigger = chevron();
    expect(screen.getByRole("button", { name: "Choose what shows here" })).toBe(trigger);
    expect(corner.lastElementChild).toBe(trigger);
    for (const cls of ["h-6", "w-6", "rounded-full", "text-muted-foreground", "hover:bg-accent", "hover:text-foreground", "data-[state=open]:bg-sidebar-primary"]) {
      expect(trigger.className, cls).toContain(cls);
    }
    expect(trigger.className).not.toContain("shadow");
    expect(trigger.className).not.toContain("bg-card");
    expect(trigger.getAttribute("aria-haspopup")).toBe("menu");
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(trigger.getAttribute("title")).toBe("Choose what shows here");

    // Nothing in the corner reads the bar's frost or icon colour.
    expect(corner.innerHTML).not.toContain("topbar-frost");
    expect(corner.innerHTML).not.toContain("--topbar-icon-color");
  });

  it("hidden widgets do not render, and the token figure is not fetched while its widget is off", async () => {
    const gateway = new MockGatewayClient({ [SHELL_CORNER_PREFS_KEY]: { items: ["running"] } });
    renderCorner(gateway);
    await settle(gateway);
    await waitFor(() => expect(screen.queryByTestId("item-providers")).toBeNull());
    expect(screen.getByText("4 running")).toBeTruthy();
    expect(screen.queryByText("tok")).toBeNull();
    expect(screen.queryByTestId("item-resources")).toBeNull();
    expect(screen.queryByTestId("item-notes")).toBeNull();
    expect(screen.getByTestId("item-bell")).toBeTruthy();
    expect(stubs.usageCalls[stubs.usageCalls.length - 1]?.enabled).toBe(false);
  });

  it("asks usage.summary for today only, in the operator's own date", async () => {
    const gateway = new MockGatewayClient({ [SHELL_CORNER_PREFS_KEY]: { items: ["tokens"] } });
    renderCorner(gateway);
    await settle(gateway);
    const now = new Date();
    const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
    const last = stubs.usageCalls[stubs.usageCalls.length - 1];
    expect(last).toEqual({ start: today, end: today, enabled: true });
  });

  it("renders no segment until a readout has its figure, so an empty pill hides itself", async () => {
    stubs.resources.data = null;
    stubs.usage.data = null;
    const gateway = new MockGatewayClient({ [SHELL_CORNER_PREFS_KEY]: { items: ["running", "tokens"] } });
    renderCorner(gateway);
    await settle(gateway);
    await waitFor(() => expect(pill()).not.toBeNull());
    expect(pill()!.childElementCount).toBe(0);
    expect(pill()!.className).toContain("empty:hidden");
    // The bell does not depend on the readouts.
    expect(screen.getByTestId("item-bell")).toBeTruthy();
  });

  it("the running segment opens the active agents page the resources panel's row opens", async () => {
    const gateway = new MockGatewayClient();
    renderCorner(gateway, { extra: <LocationProbe /> });
    await settle(gateway);
    fireEvent.click(screen.getByText("4 running"));
    expect(`${probe.pathname}${probe.search}`).toBe(ACTIVE_AGENTS_ROUTE);
    expect(ACTIVE_AGENTS_ROUTE).toBe("/manage/active-agents/by-project?scope=all");
  });

  it("jobs and scheduled render as segments when chosen, opening their pages", async () => {
    const gateway = new MockGatewayClient({ [SHELL_CORNER_PREFS_KEY]: { items: ["jobs", "scheduled"] } });
    renderCorner(gateway, { extra: <LocationProbe /> });
    await settle(gateway);
    await waitFor(() => expect(screen.queryByText("4 running")).toBeNull());

    const segments = within(pill()!).getAllByRole("button");
    expect(segments.map((segment) => segment.textContent)).toEqual(["3 active jobs", "2 scheduled"]);
    expect(segments[0].querySelector("svg")).not.toBeNull();
    expect(segments[1].querySelector("svg")).not.toBeNull();
    for (const suffix of ["jobs", "scheduled"]) {
      expect(screen.getByText(suffix).className).toContain("text-muted-foreground");
      expect(screen.getByText(suffix).className).toContain("font-normal");
      // Under 900px the suffix leaves the pill's room but not the button's
      // name: sr-only, never display: none, so the readout is "3 active jobs"
      // and not a bare "3 active" (the 2026-10-13 audit).
      expect(screen.getByText(suffix).className).toContain("max-[900px]:sr-only");
      expect(screen.getByText(suffix).className).not.toContain("max-[900px]:hidden");
    }
    expect(segments[0]).toHaveAccessibleName("3 active jobs");
    expect(segments[1]).toHaveAccessibleName("2 scheduled");
    expect(screen.queryByTestId("item-notes")).toBeNull();

    fireEvent.click(segments[0]);
    expect(`${probe.pathname}${probe.search}`).toBe(ACTIVE_JOBS_ROUTE);
    expect(ACTIVE_JOBS_ROUTE).toBe("/jobs/view/active?scope=all");
    // Away from chat the corner has contracted to the bell (B33), so the
    // scheduled segment is clicked from a fresh chat page.
    await waitFor(() => expect(pill()).toBeNull());
    cleanup();
    renderCorner(gateway, { extra: <LocationProbe /> });
    await settle(gateway);
    await waitFor(() => expect(screen.getByText("scheduled")).toBeTruthy());
    fireEvent.click(within(pill()!).getAllByRole("button")[1]);
    expect(`${probe.pathname}${probe.search}`).toBe(SCHEDULED_ROUTE);
    expect(SCHEDULED_ROUTE).toBe("/cron?scope=all");
  });

  it("leaves running agents and jobs out while nothing runs, without touching the layout, and brings them back when something does (B43)", async () => {
    stubs.resources.data = {
      available: true,
      agentsRunning: 0,
      snapshot: { memory: { workingSetBytes: 760_000_000, fraction: 0.38 } },
    };
    const gateway = new MockGatewayClient();
    const { rerender } = renderCorner(gateway, { activeJobs: 0 });
    await settle(gateway);
    // The defaults are chosen (B44), but only the always-on readouts show.
    expect(within(pill()!).getAllByRole("button").map((segment) => segment.textContent)).toEqual(["providers", "resources"]);
    expect(screen.queryByText(/running/)).toBeNull();
    expect(screen.queryByText("jobs")).toBeNull();
    // A display rule only: nothing was written, the stored set is whole.
    expect(gateway.request.mock.calls.filter(([method]) => method === "ui.prefs.set")).toHaveLength(0);
    expect(mirror()).toEqual({ items: DEFAULTS });

    // The menu still lists both, ticked, with the rule where the preview was;
    // the label keeps its full length above it.
    const menu = openMenu();
    const items = within(menu).getAllByRole("menuitemcheckbox");
    for (const key of ["running", "jobs"]) {
      const item = items.find((row) => row.dataset.shellCornerMenuItem === key)!;
      expect(item.getAttribute("aria-checked"), key).toBe("true");
      const hint = item.querySelector<HTMLElement>("[data-shell-corner-menu-hint]");
      expect(hint, key).not.toBeNull();
      expect(hint!.textContent).toBe(SHOWS_WHILE_ACTIVE_HINT);
      expect(SHOWS_WHILE_ACTIVE_HINT).toBe("Shows while active");
      for (const cls of ["text-[11px]", "text-muted-foreground"]) expect(hint!.className, cls).toContain(cls);
      expect(item.textContent).not.toMatch(/0 running|0 active/);
      // The row keeps the mock's 34px height with the hint inside it.
      expect(item.className).toContain("h-[34px]");
    }
    expect(items.find((row) => row.dataset.shellCornerMenuItem === "running")!.textContent).toContain("Running agents");
    // The always-on rows keep their previews and carry no hint.
    const resourcesRow = items.find((row) => row.dataset.shellCornerMenuItem === "resources")!;
    expect(resourcesRow.querySelector("[data-shell-corner-menu-hint]")).toBeNull();
    expect(resourcesRow.textContent).toContain("725 MB");
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });

    // Something starts: both come back, in the stored order behind provider
    // status (B74).
    stubs.resources.data = {
      available: true,
      agentsRunning: 2,
      snapshot: { memory: { workingSetBytes: 760_000_000, fraction: 0.38 } },
    };
    const Wrapper = wrapperFor(gateway);
    rerender(
      <Wrapper>
        <div data-shell-page-column>
          <ShellCorner activeJobs={1} scheduledTasks={2} />
        </div>
      </Wrapper>,
    );
    await waitFor(() => expect(within(pill()!).getAllByRole("button").map((segment) => segment.textContent)).toEqual(["providers", "2 running", "resources", "1 active job"]));
  });

  it("hangs the chevron's menu with the corner's nub, its corners round (B45)", async () => {
    const gateway = new MockGatewayClient();
    renderCorner(gateway);
    await settle(gateway);
    const menu = openMenu();
    expect(menu.hasAttribute("data-shell-corner")).toBe(true);
    expect(menu.querySelector("[data-popup-arrow]")).not.toBeNull();
    // Unclipped, so the nub Radix draws just outside it shows.
    expect(menu.className).not.toContain("overflow-hidden");
    expect(menu.className).toContain("rounded-[14px]");
  });

  it("the jobs segment says job for one", async () => {
    const gateway = new MockGatewayClient({ [SHELL_CORNER_PREFS_KEY]: { items: ["jobs"] } });
    renderCorner(gateway, { activeJobs: 1 });
    await settle(gateway);
    await waitFor(() => expect(screen.getByText("job")).toBeTruthy());
    expect(within(pill()!).getByRole("button").textContent).toBe("1 active job");
    expect(within(pill()!).getByRole("button")).toHaveAccessibleName("1 active job");
  });

  it("the jobs segment's value is the spinning count the resources badge was (B67)", async () => {
    const gateway = new MockGatewayClient({ [SHELL_CORNER_PREFS_KEY]: { items: ["resources", "jobs"] } });
    renderCorner(gateway, { activeJobs: 12, extra: <LocationProbe /> });
    await settle(gateway);
    await waitFor(() => expect(screen.getByText("jobs")).toBeTruthy());
    const [resources, jobs] = within(pill()!).getAllByRole("button");
    // The resources control still gets the stats, for its panel's Jobs row.
    expect(resources.dataset.activeJobs).toBe("12");

    // A plain segment, as tall as the others; the count is its value.
    expect(jobs.className).toBe(CORNER_SEGMENT_CLASS);
    expect(jobs).toHaveAccessibleName("12 active jobs");
    expect(jobs.getAttribute("title")).toBe("Active jobs");
    const count = jobs.querySelector<HTMLElement>("[data-active-jobs-count]")!;
    expect(count).not.toBeNull();
    // The badge's look: a 16px primary pill with 10px semibold digits, on
    // the line of the segment's 12px text, round rather than squircle.
    for (const cls of ["relative", "h-4", "min-w-4", "px-1", "text-[10px]", "font-semibold", "leading-4", "bg-primary", "text-primary-foreground", "rounded-full", "[corner-shape:round]", "shrink-0"]) {
      expect(count.className, cls).toContain(cls);
    }
    // Opaque under the digits (ruling 4), and the same at every width: only
    // the suffix leaves sight under 900px.
    expect(count.className).not.toMatch(/bg-primary\/|opacity-|max-\[900px\]/);
    // The exact count, no 9+ cap: inline, the pill grows with its digits.
    expect(count.textContent).toBe("12");
    // The compositor-only ring in the primary tone, hidden from the tree.
    const ring = count.querySelector<HTMLElement>(".spin-glow-ring")!;
    expect(ring).not.toBeNull();
    expect(ring).toHaveAttribute("aria-hidden", "true");
    expect(count.style.getPropertyValue("--spin-glow")).toBe("var(--primary)");
    expect(count.style.getPropertyValue("--spin-glow-offset")).toBe("1.5px");
    expect(count.style.getPropertyValue("--spin-glow-width")).toBe("1.5px");
    expect(count.innerHTML).not.toContain("automation-glow");
    // The digits are plain flow content in the pill, beneath the ring: lifted
    // to z-[1] above the turning ring, Chrome gives them a layer of their own
    // that is not opaque and draws them greyscale (ruling 4). The ring is the
    // pill's only element child, and nothing in the pill is positioned or
    // z-indexed but the ring.
    expect(Array.from(count.children)).toEqual([ring]);
    expect(count.lastChild?.nodeType).toBe(Node.TEXT_NODE);
    expect(count.lastChild?.textContent).toBe("12");
    expect(count.innerHTML).not.toMatch(/z-\[|relative|absolute/);
    // The order the mock reads: the briefcase, the count, then the suffix.
    const children = Array.from(jobs.children);
    expect(children[0].tagName.toLowerCase()).toBe("svg");
    expect(children[1]).toBe(count);
    expect(children[children.length - 1]).toBe(screen.getByText("jobs"));
    // The count is a value, not a control of its own.
    expect(jobs.querySelectorAll("button")).toHaveLength(0);

    fireEvent.click(jobs);
    expect(`${probe.pathname}${probe.search}`).toBe(ACTIVE_JOBS_ROUTE);
  });

  it("keeps the round form for the phone: the desktop's full corner shows jobs as its segment alone (B68)", async () => {
    const gateway = new MockGatewayClient();
    renderCorner(gateway, { path: "/", activeJobs: 3 });
    await settle(gateway);
    await waitFor(() => expect(within(pill()!).getByRole("button", { name: "3 active jobs" })).toBeTruthy());
    expect(jobsRound()).toBeNull();
    expect(document.querySelectorAll("[data-active-jobs-count]")).toHaveLength(1);
    expect(cornerRow()).toEqual(["div", "item-bell", "chevron"]);
  });

  it("the jobs count never turns at rest: no ring at zero, and the ring stands still under reduced motion (B50)", () => {
    render(<ActiveJobsCount count={0} />);
    const count = document.querySelector<HTMLElement>("[data-active-jobs-count]")!;
    expect(count.textContent).toBe("0");
    expect(count.querySelector(".spin-glow-ring")).toBeNull();
    const css = readFileSync("src/index.css", "utf8");
    expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\) \{\s*\.spin-glow-ring::before \{ animation: none; \}/);
  });

  it("leads the pill with provider status whatever order the layout was stored in, the rest in their stored order (B74)", async () => {
    registerForTest(weather);
    const text: Record<string, string> = {
      running: "4 running",
      providers: "providers",
      resources: "resources",
      jobs: "3 active jobs",
      weather: "21°",
    };
    const stored = [
      ["jobs", "resources", "running", "providers"],
      ["resources", "providers", "jobs", "running"],
      ["weather", "jobs", "providers"],
      ["providers", "weather", "running"],
    ];
    for (const items of stored) {
      const gateway = new MockGatewayClient({ [SHELL_CORNER_PREFS_KEY]: { items } });
      renderCorner(gateway);
      await settle(gateway);
      const expected = ["providers", ...items.filter((key) => key !== "providers")].map((key) => text[key]);
      await waitFor(() =>
        expect(within(pill()!).getAllByRole("button").map((segment) => segment.textContent), items.join(",")).toEqual(expected),
      );
      // A display rule: the stored layout keeps the order it was written in.
      expect(gateway.request.mock.calls.filter(([method]) => method === "ui.prefs.set")).toHaveLength(0);
      expect(mirror()).toEqual({ items });
      cleanup();
      localStorage.clear();
    }
  });

  describe("the route rule (B33)", () => {
    it("names the new-chat page and chat sessions, and nothing else", () => {
      for (const path of ["/", "/chat", "/chat/abc", "/chat/abc/def"]) expect(isFullCornerRoute(path), path).toBe(true);
      for (const path of ["/chatty", "/jobs", "/search", "/cron", "/manage/agents", "/admin"]) expect(isFullCornerRoute(path), path).toBe(false);
    });

    it("shows the full set and the chevron in a chat session", async () => {
      const gateway = new MockGatewayClient();
      renderCorner(gateway, { path: "/chat/session-1" });
      await settle(gateway);
      expect(root()!.dataset.shellCornerMode).toBe("full");
      expect(pill()).not.toBeNull();
      expect(renderedOrder()).toEqual(["item-providers", "item-resources", "item-bell"]);
      expect(chevron()).toBeTruthy();
    });

    it("shows only the bell on every other page, with no pill and no chevron, leaving the layout alone", async () => {
      const gateway = new MockGatewayClient({ [SHELL_CORNER_PREFS_KEY]: { items: [...ALL] } });
      stubs.usageCalls.length = 0;
      renderCorner(gateway, { path: "/jobs" });
      await settle(gateway);
      await waitFor(() => expect(root()!.dataset.shellCornerMode).toBe("bell"));
      expect(pill()).toBeNull();
      expect(renderedOrder()).toEqual(["item-bell"]);
      expect(screen.getByTestId("item-bell").dataset.variant).toBeUndefined();
      expect(document.querySelector("[data-shell-corner-chevron]")).toBeNull();
      // The token figure is not fetched where it cannot show.
      expect(stubs.usageCalls[stubs.usageCalls.length - 1]?.enabled).toBe(false);
      // A display rule only: nothing was written.
      expect(gateway.request.mock.calls.filter(([method]) => method === "ui.prefs.set")).toHaveLength(0);
      expect(mirror()).toEqual({ items: ALL });
    });

    it("keeps the bell away from chat whatever the layout says, and even when the layout is empty (B35)", async () => {
      const gateway = new MockGatewayClient({ [SHELL_CORNER_PREFS_KEY]: { items: [] } });
      renderCorner(gateway, { path: "/search" });
      await settle(gateway);
      expect(root()!.dataset.shellCornerMode).toBe("bell");
      expect(renderedOrder()).toEqual(["item-bell"]);
      expect(screen.queryByTestId("item-notes")).toBeNull();
      expect(pill()).toBeNull();
      const column = document.querySelector<HTMLElement>("[data-shell-page-column]")!;
      expect(column.style.getPropertyValue("--shell-corner-w")).toMatch(/^\d+px$/);
    });
  });

  describe("on a phone (B1 as overturned)", () => {
    it("shows provider status, resources and running jobs as round controls, then its icon widgets, the bell and the chevron on the chat pages, and no readouts (A6, B68)", async () => {
      stubs.isMobile = true;
      const gateway = new MockGatewayClient({ [SHELL_CORNER_PREFS_KEY]: { items: [...ALL] } });
      renderCorner(gateway, { path: "/chat/session-1" });
      await settle(gateway);
      await waitFor(() => expect(screen.getByTestId("item-notes")).toBeTruthy());
      expect(root()!.dataset.shellCornerMode).toBe("full");
      // The pill stays unmounted below md, and the text readouts with it.
      expect(pill()).toBeNull();
      expect(screen.queryByText(/running/)).toBeNull();
      expect(screen.queryByText("jobs")).toBeNull();
      expect(screen.queryByText("scheduled")).toBeNull();
      // Provider status and resources take their round form, so their panels
      // and alerts stay within reach on a phone; the jobs figures they carry
      // are for the resources panel's rows.
      expect(screen.getByTestId("item-providers").dataset.variant).toBe("corner");
      const resources = screen.getByTestId("item-resources");
      expect(resources.dataset.variant).toBe("corner");
      expect(resources.dataset.activeJobs).toBe("3");
      expect(resources.dataset.scheduledTasks).toBe("2");
      // Jobs takes its round form while jobs run, so a phone has the running
      // count again (B68): one count, on the jobs circle. That the resources
      // circle carries no badge is pinned in system-resources-chip.test.tsx,
      // as this file mocks the chip.
      expect(jobsRound()).not.toBeNull();
      expect(jobsRound()).toHaveAccessibleName("3 active jobs");
      expect(document.querySelectorAll("[data-active-jobs-count]")).toHaveLength(1);
      expect(jobsRound()!.contains(document.querySelector("[data-active-jobs-count]"))).toBe(true);
      // The round forms in the stored order, ahead of the icon widgets, as
      // the pill is on the desktop; then the bell and the chevron.
      expect(cornerRow()).toEqual(["item-providers", "item-resources", "round-jobs", "item-notes", "item-bell", "chevron"]);
      expect(root()!.lastElementChild).toBe(chevron());
      // The token figure is not fetched where it cannot show.
      expect(stubs.usageCalls.length).toBeGreaterThan(0);
      expect(stubs.usageCalls.every((call) => !call.enabled)).toBe(true);
      // The stored layout is untouched: a display rule only.
      expect(gateway.request.mock.calls.filter(([method]) => method === "ui.prefs.set")).toHaveLength(0);
      expect(mirror()).toEqual({ items: ALL });
    });

    it("leads the round forms with provider status whatever order the layout was stored in (B74)", async () => {
      stubs.isMobile = true;
      const gateway = new MockGatewayClient({ [SHELL_CORNER_PREFS_KEY]: { items: ["jobs", "resources", "notes", "providers"] } });
      renderCorner(gateway, { path: "/chat/session-1" });
      await settle(gateway);
      await waitFor(() => expect(screen.getByTestId("item-providers")).toBeTruthy());
      // Provider status first; jobs and resources keep their stored order,
      // ahead of the icon widgets; then the bell and the chevron.
      expect(cornerRow()).toEqual(["item-providers", "round-jobs", "item-resources", "item-notes", "item-bell", "chevron"]);
      expect(mirror()).toEqual({ items: ["jobs", "resources", "notes", "providers"] });
    });

    it("gives the 24px chevron a finger's reach that stops short of the bell's", async () => {
      stubs.isMobile = true;
      const gateway = new MockGatewayClient();
      renderCorner(gateway, { path: "/" });
      await settle(gateway);
      const reach = chevron().querySelector<HTMLElement>("[data-shell-touch-reach]");
      expect(reach).not.toBeNull();
      expect(reach).toHaveAttribute("aria-hidden", "true");
      for (const cls of ["-top-2.5", "-bottom-2.5", "-right-2.5", "-left-1", "hidden", "[@media(pointer:coarse)]:block"]) {
        expect(reach!.className, cls).toContain(cls);
      }
      expect(chevron().className).toContain("relative");
    });

    it("is the bell alone everywhere else, as on the desktop (B33)", async () => {
      stubs.isMobile = true;
      const gateway = new MockGatewayClient({ [SHELL_CORNER_PREFS_KEY]: { items: [...ALL] } });
      renderCorner(gateway, { path: "/jobs" });
      await settle(gateway);
      await waitFor(() => expect(root()!.dataset.shellCornerMode).toBe("bell"));
      expect(renderedOrder()).toEqual(["item-bell"]);
      expect(document.querySelector("[data-shell-corner-chevron]")).toBeNull();
    });

    it("draws running jobs as the briefcase on the floating row's surface, the spinning count its badge, and opens the active jobs (B68)", async () => {
      stubs.isMobile = true;
      const gateway = new MockGatewayClient({ [SHELL_CORNER_PREFS_KEY]: { items: ["jobs"] } });
      renderCorner(gateway, { path: "/", activeJobs: 12, extra: <LocationProbe /> });
      await settle(gateway);
      await waitFor(() => expect(jobsRound()).not.toBeNull());
      const round = jobsRound()!;
      expect(round.parentElement).toBe(root());
      expect(round.getAttribute("type")).toBe("button");
      // The segment's words: "12 active jobs", the exact count.
      expect(round).toHaveAccessibleName("12 active jobs");
      expect(round.getAttribute("title")).toBe("Active jobs");

      // A 32px circle on the floating row's one surface (B34), as the other
      // round items are; .shell-float owns the height, the radius, the
      // opaque card fill, the raised tier and the square backing.
      const classes = round.className.split(/\s+/);
      for (const cls of ["shell-float", "w-8", "relative", "shrink-0", "text-foreground", "hover:bg-accent"]) expect(classes, cls).toContain(cls);
      for (const cls of ["shell-backed", "h-8", "rounded-full", "bg-card", "shadow-raised"]) expect(classes, cls).not.toContain(cls);
      expect(round.className).not.toMatch(/bg-card\/|bg-background\/|opacity-|backdrop-/);

      // The briefcase first, the 16px glyph at the corner's stroke.
      const glyph = round.firstElementChild!;
      expect(glyph.tagName.toLowerCase()).toBe("svg");
      expect(glyph).toHaveAttribute("aria-hidden", "true");
      expect(glyph.getAttribute("class")).toContain("h-4 w-4");
      expect(glyph.getAttribute("stroke-width")).toBe("1.75");

      // The badge: ActiveJobsCount as the segment draws it, where the mock's
      // .badge sits on the bell, 3px above and 3px past the circle.
      const badge = round.querySelector<HTMLElement>("[data-shell-corner-round-badge]")!;
      expect(badge).not.toBeNull();
      expect(badge).toHaveAttribute("aria-hidden", "true");
      for (const cls of ["absolute", "-right-[3px]", "-top-[3px]"]) expect(badge.className, cls).toContain(cls);
      const count = badge.querySelector<HTMLElement>("[data-active-jobs-count]")!;
      expect(Array.from(badge.children)).toEqual([count]);
      for (const cls of ["h-4", "min-w-4", "px-1", "text-[10px]", "font-semibold", "leading-4", "bg-primary", "text-primary-foreground", "rounded-full", "[corner-shape:round]"]) {
        expect(count.className, cls).toContain(cls);
      }
      // Opaque under the digits (ruling 4).
      expect(count.className).not.toMatch(/bg-primary\/|opacity-/);
      // The exact count, as the segment shows it.
      expect(count.textContent).toBe("12");
      const ring = count.querySelector<HTMLElement>(".spin-glow-ring")!;
      expect(ring).not.toBeNull();
      expect(ring).toHaveAttribute("aria-hidden", "true");
      expect(count.style.getPropertyValue("--spin-glow")).toBe("var(--primary)");

      // ClearType (ruling 4, B67): the digits are plain flow content beneath
      // the ring, never lifted above it, and nothing in the circle paints
      // after the badge, so nothing sits above the turning ring. The finger's
      // reach comes before the badge for that reason.
      expect(Array.from(count.children)).toEqual([ring]);
      expect(count.lastChild?.nodeType).toBe(Node.TEXT_NODE);
      expect(count.innerHTML).not.toMatch(/z-\[|relative|absolute/);
      const reach = round.querySelector<HTMLElement>("[data-shell-touch-reach]")!;
      expect(reach).not.toBeNull();
      expect(round.lastElementChild).toBe(badge);
      expect(Array.from(round.children).indexOf(reach)).toBeLessThan(Array.from(round.children).indexOf(badge));

      // One control: the badge is part of the circle, not a button of its own.
      expect(round.querySelectorAll("button")).toHaveLength(0);
      fireEvent.click(round);
      expect(`${probe.pathname}${probe.search}`).toBe(ACTIVE_JOBS_ROUTE);
    });

    it("says job for one, and leaves the corner while nothing runs, the layout untouched (B43, B68)", async () => {
      stubs.isMobile = true;
      const gateway = new MockGatewayClient();
      const { rerender } = renderCorner(gateway, { path: "/", activeJobs: 1 });
      await settle(gateway);
      await waitFor(() => expect(jobsRound()).not.toBeNull());
      expect(jobsRound()).toHaveAccessibleName("1 active job");
      expect(jobsRound()!.querySelector("[data-active-jobs-count]")!.textContent).toBe("1");

      // The jobs finish: the circle goes, and with it the only ring.
      const Wrapper = wrapperFor(gateway);
      rerender(
        <Wrapper>
          <div data-shell-page-column>
            <ShellCorner activeJobs={0} scheduledTasks={2} />
          </div>
        </Wrapper>,
      );
      await waitFor(() => expect(jobsRound()).toBeNull());
      expect(document.querySelector("[data-active-jobs-count]")).toBeNull();
      expect(document.querySelector(".spin-glow-ring")).toBeNull();
      expect(cornerRow()).toEqual(["item-providers", "item-resources", "item-bell", "chevron"]);
      // A display rule only: Jobs stays chosen and nothing was written.
      expect(gateway.request.mock.calls.filter(([method]) => method === "ui.prefs.set")).toHaveLength(0);
      expect(mirror()).toEqual({ items: DEFAULTS });
    });

    it("keeps the running-jobs circle out of the bell-only corner, on a phone and on a desktop, away from chat and beside tabs (B33, panels ruling 9, B68)", async () => {
      const gateway = new MockGatewayClient({ [SHELL_CORNER_PREFS_KEY]: { items: [...ALL] } });
      for (const [isMobile, path] of [[true, "/jobs"], [false, "/dashboard"], [true, "/chat/session-1"], [false, "/chat/session-1"]] as const) {
        const tabs = path.startsWith("/chat/");
        stubs.isMobile = isMobile;
        setPanelsOpen(tabs);
        try {
          renderCorner(gateway, { path, activeJobs: 3 });
          await settle(gateway);
          await waitFor(() => expect(root()!.dataset.shellCornerMode, `${path} ${isMobile}`).toBe("bell"));
          expect(jobsRound(), `${path} ${isMobile}`).toBeNull();
          expect(document.querySelector("[data-active-jobs-count]"), `${path} ${isMobile}`).toBeNull();
          expect(renderedOrder(), `${path} ${isMobile}`).toEqual(["item-bell"]);
        } finally {
          // Unmounted first, so the store's change reaches no mounted corner.
          cleanup();
          setPanelsOpen(false);
        }
      }
    });
  });

  it("the chevron menu lists every widget but the bell to the mock's geometry, with its state and a live preview where known", async () => {
    const gateway = new MockGatewayClient({ [SHELL_CORNER_PREFS_KEY]: { items: ["running"] } });
    renderCorner(gateway);
    await settle(gateway);
    await waitFor(() => expect(screen.queryByTestId("item-providers")).toBeNull());

    const menu = openMenu();
    expect(chevron().getAttribute("aria-expanded")).toBe("true");
    // 248px, 14px corners, 6px padding, the floating tier, no border, opaque.
    for (const cls of ["w-[248px]", "rounded-[14px]", "p-1.5", "shadow-floating", "border-0", "bg-popover"]) {
      expect(menu.className, cls).toContain(cls);
    }
    const heading = within(menu).getByText("Show in this corner");
    expect(heading.className).toContain("text-sm");
    expect(heading.className).toContain("font-semibold");
    // The mock's 1.45 line height.
    expect(heading.className).toContain("leading-[1.45]");
    const reset = within(menu).getByRole("menuitem", { name: "Reset" });
    expect(reset.className).toContain("text-xs");
    expect(reset.className).toContain("text-muted-foreground");
    // A button in the mock, so normal tracking.
    expect(reset.className).toContain("tracking-normal");
    const foot = within(menu).getByText(/Pick what you want to glance at/);
    expect(foot.textContent).toBe("Pick what you want to glance at. Everything else stays one click away under the bell or in Admin.");
    expect(foot.className).toContain("text-[11px]");
    expect(foot.className).toContain("text-muted-foreground");
    expect(foot.className).toContain("leading-[1.45]");
    // The rule is the Hairline (the mock's --hair), not the lighter --border.
    expect(foot.className).toContain("border-t");
    expect(foot.className).toContain("border-input");
    expect(foot.className).not.toContain("border-border");

    const items = within(menu).getAllByRole("menuitemcheckbox");
    expect(items).toHaveLength(ALL.length);
    // Provider status first, the rest in the mock's order (B74).
    expect(items.map((item) => item.dataset.shellCornerMenuItem)).toEqual(MENU);
    expect(items.map((item) => item.getAttribute("aria-checked"))).toEqual([
      "false", "true", "false", "false", "false", "false", "false",
    ]);
    for (const [index, label] of ["Provider status", "Running agents", "Token usage", "Resources", "Jobs", "Scheduled", "Notes"].entries()) {
      expect(items[index].textContent).toContain(label);
    }
    // The bell is not a choice (B35).
    expect(within(menu).queryByText("Notifications")).toBeNull();
    for (const item of items) {
      // 34px rows with 9px corners and the hover tone; shadcn's own indicator
      // hidden; the mock's 16px tick box, filled with the primary tone when on.
      for (const cls of ["h-[34px]", "rounded-[9px]", "gap-2.5", "px-2", "tracking-normal", "[&>span:first-child]:hidden", "group"]) {
        expect(item.className, cls).toContain(cls);
      }
      const tick = item.querySelector<HTMLElement>("[data-shell-corner-tick]")!;
      expect(tick).not.toBeNull();
      // Unticked, its border is the Hairline (the mock's .tick).
      for (const cls of ["h-4", "w-4", "rounded-[5px]", "border-[1.5px]", "border-input", "group-data-[state=checked]:bg-primary", "group-data-[state=checked]:border-primary"]) {
        expect(tick.className, cls).toContain(cls);
      }
      expect(tick.className).not.toContain("border-border");
      expect(tick.querySelector("svg")?.getAttribute("class")).toContain("group-data-[state=checked]:visible");
      // The widget's own icon, muted, then the label.
      const icon = item.querySelector(":scope > svg");
      expect(icon).not.toBeNull();
      expect(icon!.getAttribute("class")).toContain("text-muted-foreground");
    }
    expect(items[0].dataset.state).toBe("unchecked");
    expect(items[1].dataset.state).toBe("checked");

    // Notes wears the mock's i-note, the sticky note with its folded corner.
    expect(items[6].querySelector(":scope > svg")!.getAttribute("class")).toContain("lucide-sticky-note");

    // Previews come from data already in hand: the monitor's count and
    // memory, the job stats. The token figure is fetched while the menu is
    // open, so its row previews it although the widget is off, as the mock's
    // does ("1.2M tok").
    const previewOf = (item: HTMLElement) => item.querySelector(".text-\\[11px\\]")?.textContent ?? null;
    expect(previewOf(items[0])).toBeNull();
    expect(previewOf(items[1])).toBe("4 running");
    expect(stubs.usageCalls[stubs.usageCalls.length - 1]?.enabled).toBe(true);
    await waitFor(() => expect(previewOf(within(screen.getByRole("menu")).getAllByRole("menuitemcheckbox")[2])).toBe("1.2M tok"));
    expect(screen.queryByText("tok")).toBeNull();
    expect(previewOf(items[3])).toBe("725 MB");
    expect(previewOf(items[4])).toBe("3 active");
    expect(previewOf(items[5])).toBe("2 scheduled");
    expect(previewOf(items[1])).not.toBeNull();
    expect(items[1].querySelector(".text-\\[11px\\]")?.className).toContain("text-muted-foreground");
  });

  it("ticking a widget in the menu writes the preference and shows the widget without closing the menu", async () => {
    const gateway = new MockGatewayClient({ [SHELL_CORNER_PREFS_KEY]: { items: ["running"] } });
    renderCorner(gateway);
    await settle(gateway);
    await waitFor(() => expect(screen.queryByTestId("item-providers")).toBeNull());

    const menu = openMenu();
    fireEvent.click(within(menu).getAllByRole("menuitemcheckbox")[2]);
    await waitFor(() => expect(gateway.lastWrite()?.prefs).toEqual({
      [SHELL_CORNER_PREFS_KEY]: { items: ["running", "tokens"] },
    }));
    expect(gateway.lastWrite()?.sourceId).toEqual(expect.any(String));
    expect(screen.getByRole("menu")).toBeTruthy();
    const items = within(screen.getByRole("menu")).getAllByRole("menuitemcheckbox");
    expect(items[2].dataset.shellCornerMenuItem).toBe("tokens");
    expect(items[2].getAttribute("aria-checked")).toBe("true");
    expect(items[2].textContent).toContain("1.2M tok");
    expect(screen.getByText("tok")).toBeTruthy();

    fireEvent.click(items[6]);
    await waitFor(() => expect(screen.getByTestId("item-notes")).toBeTruthy());
    expect(gateway.lastWrite()?.prefs).toEqual({ [SHELL_CORNER_PREFS_KEY]: { items: ["running", "tokens", "notes"] } });
    // Notes sits before the always-on bell.
    expect(renderedOrder()).toEqual(["item-notes", "item-bell"]);
  });

  it("Reset in the menu restores the defaults", async () => {
    const gateway = new MockGatewayClient({ [SHELL_CORNER_PREFS_KEY]: { items: ["notes"] } });
    renderCorner(gateway);
    await settle(gateway);
    await waitFor(() => expect(screen.getByTestId("item-notes")).toBeTruthy());
    expect(pill()).toBeNull();

    const menu = openMenu();
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Reset" }));
    await waitFor(() => expect(screen.queryByTestId("item-notes")).toBeNull());
    expect(screen.getByTestId("item-providers")).toBeTruthy();
    expect(screen.getByTestId("item-bell")).toBeTruthy();
    expect(gateway.lastWrite()?.prefs).toEqual({ [SHELL_CORNER_PREFS_KEY]: { items: DEFAULTS } });
    expect(mirror()).toEqual({ items: DEFAULTS });
    expect(screen.getByRole("menu")).toBeTruthy();
  });

  it("a registered widget renders in its kind's container, is listed in the menu, and survives the stored layout", async () => {
    registerForTest(weather);
    registerForTest(radio);
    const gateway = new MockGatewayClient({ [SHELL_CORNER_PREFS_KEY]: { items: ["running", "weather", "radio"] } });
    renderCorner(gateway);
    await settle(gateway);
    await waitFor(() => expect(screen.getByTestId("item-weather")).toBeTruthy());

    // The readout sits in the pill after the running segment; the icon widget
    // follows the pill in the stored order, before the bell.
    expect(within(pill()!).getAllByRole("button").map((segment) => segment.textContent)).toEqual(["4 running", "21°"]);
    expect(renderedOrder()).toEqual(["item-weather", "item-radio", "item-bell"]);
    expect(pill()!.nextElementSibling).toBe(screen.getByTestId("item-radio"));

    const menu = openMenu();
    const items = within(menu).getAllByRole("menuitemcheckbox");
    expect(items.map((item) => item.dataset.shellCornerMenuItem)).toEqual([...MENU, "weather", "radio"]);
    expect(items[7].getAttribute("aria-checked")).toBe("true");
    expect(items[7].textContent).toContain("Weather");
    expect(items[7].textContent).toContain("21° clear");
    expect(items[8].textContent).toContain("Radio");

    // Turning it off writes the key out like any built-in.
    fireEvent.click(items[7]);
    await waitFor(() => expect(gateway.lastWrite()?.prefs).toEqual({
      [SHELL_CORNER_PREFS_KEY]: { items: ["running", "radio"] },
    }));
    expect(screen.queryByTestId("item-weather")).toBeNull();
  });

  it("a widget registered after the corner mounted appears in the menu", async () => {
    const gateway = new MockGatewayClient();
    renderCorner(gateway);
    await settle(gateway);
    act(() => { registerForTest(radio); });
    const menu = openMenu();
    const items = within(menu).getAllByRole("menuitemcheckbox");
    expect(items.map((item) => item.dataset.shellCornerMenuItem)).toEqual([...MENU, "radio"]);
    expect(items[7].getAttribute("aria-checked")).toBe("false");
    fireEvent.click(items[7]);
    await waitFor(() => expect(screen.getByTestId("item-radio")).toBeTruthy());
    expect(renderedOrder()).toEqual(["item-providers", "item-resources", "item-radio", "item-bell"]);
  });

  it("tells the page column how wide it is through --shell-corner-w", async () => {
    const gateway = new MockGatewayClient();
    const { unmount } = renderCorner(gateway);
    const column = document.querySelector<HTMLElement>("[data-shell-page-column]")!;
    expect(column.style.getPropertyValue("--shell-corner-w")).toMatch(/^\d+px$/);
    unmount();
    expect(column.style.getPropertyValue("--shell-corner-w")).toBe("");
  });
});

describe("the corner's search (B75)", () => {
  it("leads the row on a desktop as a round control, left of the pill, and opens search", async () => {
    const gateway = new MockGatewayClient();
    const onSearch = vi.fn();
    renderCorner(gateway, { path: "/chat/main", onSearch });
    await settle(gateway);
    const root = document.querySelector<HTMLElement>("[data-shell-corner-root]")!;
    const search = within(root).getByRole("button", { name: "Search" });
    expect(root.firstElementChild).toBe(search);
    expect(search.className).toContain("shell-float w-8");
    expect(search).toHaveAttribute("title", "Search (Ctrl K)");
    fireEvent.click(search);
    expect(onSearch).toHaveBeenCalledTimes(1);
  });

  it("stays in the bell-only corner away from chat", async () => {
    const gateway = new MockGatewayClient();
    renderCorner(gateway, { path: "/dashboard", onSearch: vi.fn() });
    await settle(gateway);
    expect(screen.getByRole("button", { name: "Search" })).toBeInTheDocument();
  });

  it("is absent where the page has the launcher pill, and on a phone, which keeps it in the drawer", async () => {
    const gateway = new MockGatewayClient();
    renderCorner(gateway);
    await settle(gateway);
    expect(screen.queryByRole("button", { name: "Search" })).toBeNull();
    cleanup();
    stubs.isMobile = true;
    const phone = new MockGatewayClient();
    renderCorner(phone, { onSearch: vi.fn() });
    await settle(phone);
    expect(screen.queryByRole("button", { name: "Search" })).toBeNull();
  });

  it("is given no search by the layout on the new-chat page, where the pill is centred (B6)", () => {
    const layout = readFileSync("src/components/Layout.tsx", "utf8");
    expect(layout).toContain("{...(shellSearch.showPill ? {} : { onSearch: shellSearch.openSearch })}");
  });
});
