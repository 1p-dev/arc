/** @vitest-environment jsdom */

import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mobileState = { mobile: false };
const gatewayState = vi.hoisted(() => ({
  status: "disconnected" as "connected" | "disconnected",
  request: vi.fn(),
  on: vi.fn(() => () => {}),
  onStatus: vi.fn(() => () => {}),
}));
vi.mock("@/hooks/use-mobile", () => ({
  useIsMobile: () => mobileState.mobile,
}));
vi.mock("@/gateway/hooks", () => ({
  useGateway: () => gatewayState,
  useGatewayStatus: () => ({ status: gatewayState.status, error: null }),
}));

import { ModelRoutingEditor } from "@/components/ModelRoutingEditor";
import { fixedRuleRunOnContext } from "@/components/settings/RoutingSection";
import { CHAIN_ENTRY_HARNESSES, formatChainEntry, splitTrailingThinkingLevel } from "@/lib/chainEntry";
import { RUN_ON_OPTIONS } from "@/lib/chainEntryHarness";
import type { ModelChoice, ProviderMeta } from "@/monitors/hooks";

const MODELS: ModelChoice[] = [
  {
    id: "claude-fable-5",
    name: "Claude Fable",
    provider: "anthropic",
    effort: { levels: ["off", "low", "medium", "high"], native: "off", default: "high" },
  },
  {
    id: "gpt-5.6-terra",
    name: "GPT Terra",
    provider: "openai-codex",
    effort: { levels: ["medium", "high", "xhigh"], native: "medium", default: "high" },
  },
  {
    id: "gemini-4-neon[1m]",
    name: "Gemini 4 Neon 1M",
    provider: "google",
    effort: { levels: ["low", "medium", "high"], native: "low", default: "high" },
  },
];

const PROVIDERS: ProviderMeta[] = [
  {
    id: "anthropic:work",
    provider: "anthropic",
    source: "profile",
    type: "oauth",
    accountKind: "subscription",
    customName: "Work",
  },
  {
    id: "openai-codex:default",
    provider: "openai-codex",
    source: "profile",
    type: "oauth",
    accountKind: "subscription",
  },
  {
    id: "google:default",
    provider: "google",
    source: "profile",
    type: "api_key",
    accountKind: "api",
  },
];

class TestPointerEvent extends MouseEvent {
  readonly pointerId: number;
  readonly pointerType: string;
  constructor(type: string, props: PointerEventInit = {}) {
    super(type, props);
    this.pointerId = props.pointerId ?? 1;
    this.pointerType = props.pointerType ?? "touch";
  }
}

describe("ModelRoutingEditor harness preservation and Run on control", () => {
  beforeEach(() => {
    mobileState.mobile = false;
    gatewayState.status = "disconnected";
    gatewayState.request.mockReset();
    window.PointerEvent = TestPointerEvent as unknown as typeof PointerEvent;
    Element.prototype.setPointerCapture = vi.fn();
    Element.prototype.releasePointerCapture = vi.fn();
    Element.prototype.hasPointerCapture = vi.fn(() => true);
  });

  it("hides Run on by default (the default order) while still preserving harness on effort change, reorder, and remove", () => {
    const onChange = vi.fn();
    render(
      <ModelRoutingEditor
        modelList={[
          "anthropic/claude-fable-5@anthropic:work[low,harness=claude]",
          "google/gemini-4-neon[1m][medium,harness=antigravity]",
          "openai-codex/gpt-5.6-terra[harness=codex]",
        ]}
        onChange={onChange}
        connectedModels={MODELS}
        connectedProviders={PROVIDERS}
      />,
    );

    // No Run on buttons rendered when showRunOn is omitted.
    expect(screen.queryByRole("button", { name: /^Run on / })).toBeNull();

    // Changing effort preserves both @profile and harness=claude.
    fireEvent.click(screen.getByRole("button", { name: "Effort for Claude Fable: Low" }));
    fireEvent.click(
      within(screen.getByRole("radiogroup", { name: "Effort for Claude Fable" })).getByRole("radio", {
        name: /^High/,
      }),
    );
    expect(onChange).toHaveBeenLastCalledWith([
      "anthropic/claude-fable-5@anthropic:work[high,harness=claude]",
      "google/gemini-4-neon[1m][medium,harness=antigravity]",
      "openai-codex/gpt-5.6-terra[harness=codex]",
    ]);

    // Clearing effort ("Use the default") strips level while preserving harness=claude.
    fireEvent.click(screen.getByRole("button", { name: "Use the default" }));
    expect(onChange).toHaveBeenLastCalledWith([
      "anthropic/claude-fable-5@anthropic:work[harness=claude]",
      "google/gemini-4-neon[1m][medium,harness=antigravity]",
      "openai-codex/gpt-5.6-terra[harness=codex]",
    ]);

    // Variant bracket [1m] + harness survives effort change too.
    fireEvent.click(screen.getByRole("button", { name: "Effort for Gemini 4 Neon 1M: Medium" }));
    fireEvent.click(
      within(screen.getByRole("radiogroup", { name: "Effort for Gemini 4 Neon 1M" })).getByRole("radio", {
        name: /^High/,
      }),
    );
    expect(onChange).toHaveBeenLastCalledWith([
      "anthropic/claude-fable-5@anthropic:work[low,harness=claude]",
      "google/gemini-4-neon[1m][high,harness=antigravity]",
      "openai-codex/gpt-5.6-terra[harness=codex]",
    ]);

    // Keyboard reorder preserves every entry's harness and level.
    fireEvent.keyDown(screen.getByLabelText("Reorder GPT Terra, or press for options"), {
      key: "ArrowUp",
      altKey: true,
    });
    expect(onChange).toHaveBeenLastCalledWith([
      "anthropic/claude-fable-5@anthropic:work[low,harness=claude]",
      "openai-codex/gpt-5.6-terra[harness=codex]",
      "google/gemini-4-neon[1m][medium,harness=antigravity]",
    ]);

    // Remove drops only the chosen row and keeps the other harnesses untouched.
    fireEvent.click(screen.getByRole("button", { name: "Remove from order: Gemini 4 Neon 1M" }));
    expect(onChange).toHaveBeenLastCalledWith([
      "anthropic/claude-fable-5@anthropic:work[low,harness=claude]",
      "openai-codex/gpt-5.6-terra[harness=codex]",
    ]);
  });

  it("renders Run on beside effort when showRunOn is enabled, offers Auto plus all 7 canonical harnesses, and writes/clears harness cleanly", () => {
    const onChange = vi.fn();
    render(
      <ModelRoutingEditor
        showRunOn
        modelList={["anthropic/claude-fable-5[low]", "openai-codex/gpt-5.6-terra[high,harness=codex]"]}
        onChange={onChange}
        connectedModels={MODELS}
        connectedProviders={PROVIDERS}
      />,
    );

    const row0RunOn = screen.getByRole("button", { name: "Run on Auto for Claude Fable" });
    const row1RunOn = screen.getByRole("button", { name: "Run on Codex for GPT Terra" });
    expect(row0RunOn).toBeInTheDocument();
    expect(row1RunOn).toBeInTheDocument();

    // Open popover for row 0: heading keeps harness Auto distinct ("Choose where to run")
    // and Auto has no description line.
    fireEvent.click(row0RunOn);
    expect(screen.getByText("Choose where to run")).toBeInTheDocument();
    expect(screen.queryByText(/Choose where to run automatically within the pool/i)).toBeNull();
    expect(screen.queryByText(/Not used yet/i)).toBeNull();

    const group = screen.getByRole("radiogroup", { name: "Choose where to run Claude Fable" });
    const radios = within(group).getAllByRole("radio");
    expect(radios.map((el) => el.getAttribute("data-run-on-option"))).toEqual(["auto", ...CHAIN_ENTRY_HARNESSES]);
    expect(radios).toHaveLength(RUN_ON_OPTIONS.length);
    expect(radios[0]).toHaveAttribute("aria-checked", "true");
    expect(radios[0].textContent).toBe("Auto");

    // Keyboard arrow navigation (vertical + horizontal + Home/End) moves focus inside the radiogroup.
    radios[0].focus();
    fireEvent.keyDown(radios[0], { key: "ArrowDown" });
    expect(document.activeElement).toBe(radios[1]);
    fireEvent.keyDown(radios[1], { key: "ArrowRight" });
    expect(document.activeElement).toBe(radios[2]);
    fireEvent.keyDown(radios[2], { key: "ArrowLeft" });
    expect(document.activeElement).toBe(radios[1]);
    fireEvent.keyDown(radios[1], { key: "End" });
    expect(document.activeElement).toBe(radios[radios.length - 1]);
    fireEvent.keyDown(radios[radios.length - 1], { key: "Home" });
    expect(document.activeElement).toBe(radios[0]);

    // Selecting Claude Code writes [low,harness=claude] (canonical order: level then harness).
    fireEvent.click(within(group).getByRole("radio", { name: /Claude Code/ }));
    expect(onChange).toHaveBeenLastCalledWith([
      "anthropic/claude-fable-5[low,harness=claude]",
      "openai-codex/gpt-5.6-terra[high,harness=codex]",
    ]);

    // Selecting Auto on row 1 clears harness=codex (never writes harness=auto) and keeps [high].
    fireEvent.click(row1RunOn);
    const group1 = screen.getByRole("radiogroup", { name: "Choose where to run GPT Terra" });
    fireEvent.click(within(group1).getByRole("radio", { name: /^Auto/ }));
    expect(onChange).toHaveBeenLastCalledWith(["anthropic/claude-fable-5[low]", "openai-codex/gpt-5.6-terra[high]"]);
  });

  it("supports the same model twice with different harnesses, keeps order on reorder and remove, and lets the picker add a second row when showRunOn is on", () => {
    const onChange = vi.fn();
    const { container } = render(
      <ModelRoutingEditor
        showRunOn
        modelList={["anthropic/claude-fable-5[high,harness=claude]", "anthropic/claude-fable-5[low,harness=arc]"]}
        onChange={onChange}
        connectedModels={MODELS}
        connectedProviders={PROVIDERS}
      />,
    );

    const rows = [...container.querySelectorAll<HTMLElement>("[data-routing-row]")];
    expect(rows).toHaveLength(2);
    expect(within(rows[0]).getByRole("button", { name: "Run on Claude Code for Claude Fable" })).toBeInTheDocument();
    expect(within(rows[1]).getByRole("button", { name: "Run on Arc for Claude Fable" })).toBeInTheDocument();

    // Reorder second row above first: order and distinct harnesses + efforts stay intact.
    const grips = screen.getAllByLabelText("Reorder Claude Fable, or press for options");
    fireEvent.keyDown(grips[1], { key: "ArrowUp", altKey: true });
    expect(onChange).toHaveBeenLastCalledWith([
      "anthropic/claude-fable-5[low,harness=arc]",
      "anthropic/claude-fable-5[high,harness=claude]",
    ]);

    // Drag reorder of the first row past the second preserves both entries accurately.
    const origRect = Element.prototype.getBoundingClientRect;
    Element.prototype.getBoundingClientRect = function (this: Element) {
      const raw = this.getAttribute("data-reorder-item");
      if (raw !== null) {
        const top = Number(raw) * 40;
        return {
          top,
          bottom: top + 40,
          left: 0,
          right: 100,
          width: 100,
          height: 40,
          x: 0,
          y: top,
          toJSON() {},
        } as DOMRect;
      }
      const slots = [...this.querySelectorAll("[data-reorder-item]")].map((el) =>
        Number(el.getAttribute("data-reorder-item")),
      );
      if (slots.length > 0) {
        const top = Math.min(...slots) * 40;
        const bottom = Math.max(...slots) * 40 + 40;
        return {
          top,
          bottom,
          left: 0,
          right: 100,
          width: 100,
          height: bottom - top,
          x: 0,
          y: top,
          toJSON() {},
        } as DOMRect;
      }
      return origRect.call(this);
    };
    try {
      fireEvent.pointerDown(grips[0], { pointerId: 1, clientY: 5, pointerType: "touch" });
      fireEvent.pointerMove(grips[0], { pointerId: 1, clientY: 60, pointerType: "touch" });
      fireEvent.pointerUp(grips[0], { pointerId: 1, clientY: 60, pointerType: "touch" });
    } finally {
      Element.prototype.getBoundingClientRect = origRect;
    }
    expect(onChange).toHaveBeenLastCalledWith([
      "anthropic/claude-fable-5[low,harness=arc]",
      "anthropic/claude-fable-5[high,harness=claude]",
    ]);

    // Remove the first row only: second row keeps its exact harness and effort.
    const removeButtons = screen.getAllByRole("button", { name: "Remove from order: Claude Fable" });
    fireEvent.click(removeButtons[0]);
    expect(onChange).toHaveBeenLastCalledWith(["anthropic/claude-fable-5[low,harness=arc]"]);

    // Adding the same model again via the picker appends a new row (starting at Auto) instead of deduping it away.
    fireEvent.click(screen.getByRole("button", { name: "Add model" }));
    fireEvent.click(screen.getByRole("button", { name: "Use Claude Fable" }));
    expect(onChange).toHaveBeenLastCalledWith([
      "anthropic/claude-fable-5[high,harness=claude]",
      "anthropic/claude-fable-5[low,harness=arc]",
      "anthropic/claude-fable-5",
    ]);
  });

  it("never silently clears any saved harness choice (including cross-provider pairs) and round-trips through parser/formatter", () => {
    const onChange = vi.fn();
    const raw = "openai-codex/gpt-5.6-terra[high,harness=antigravity]";
    render(
      <ModelRoutingEditor
        showRunOn
        modelList={[raw]}
        onChange={onChange}
        connectedModels={MODELS}
        connectedProviders={PROVIDERS}
      />,
    );

    expect(screen.getByRole("button", { name: "Run on Antigravity CLI for GPT Terra" })).toBeInTheDocument();
    expect(onChange).not.toHaveBeenCalled();

    // Round-trip sanity through parser & formatter.
    const parsed = splitTrailingThinkingLevel(raw);
    expect(parsed).toEqual({
      ref: "openai-codex/gpt-5.6-terra",
      thinking: "high",
      harness: "antigravity",
    });
    expect(formatChainEntry(parsed.ref, parsed.thinking, parsed.harness)).toBe(raw);
  });

  it("opens as a bottom sheet on phones with a single heading and picks a harness cleanly", () => {
    mobileState.mobile = true;
    const onChange = vi.fn();
    render(
      <ModelRoutingEditor
        showRunOn
        modelList={["anthropic/claude-fable-5[high]"]}
        onChange={onChange}
        connectedModels={MODELS}
        connectedProviders={PROVIDERS}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Run on Auto for Claude Fable" }));
    const sheet = document.querySelector("[data-responsive-sheet]") as HTMLElement;
    expect(sheet).not.toBeNull();
    // Only the DrawerTitle heading ("Choose where to run Claude Fable"), never a duplicate "Choose where to run" title.
    expect(within(sheet).getByText("Choose where to run Claude Fable")).toBeInTheDocument();
    expect(within(sheet).queryByText("Choose where to run")).toBeNull();

    const group = within(sheet).getByRole("radiogroup", { name: "Choose where to run Claude Fable" });
    fireEvent.click(within(group).getByRole("radio", { name: /Claude Code/ }));
    expect(onChange).toHaveBeenLastCalledWith(["anthropic/claude-fable-5[high,harness=claude]"]);
  });

  it("shows Mai's Claude sign-in warnings and OpenCode refusal in a rule's menu without a pool, replacing static lines and keeping Auto and unwarned rows unchanged", async () => {
    const WARNED = "On a Claude sign-in, Anthropic may charge extra usage or refuse.";
    const REFUSED =
      "Anthropic refuses this on a Claude sign-in without extra usage. Turn on extra usage, or add an Anthropic API key.";
    const OWN_MODELS = "Antigravity runs only the models its sign-in offers, and may not have this one.";

    gatewayState.status = "connected";
    gatewayState.request.mockImplementation(async (method: string) => {
      if (method === "routing.eligibleHarnesses") {
        // Deliberately omit `pool`: a rule's check usually has no pool.
        return {
          ok: true,
          payload: {
            entry: "anthropic/claude-fable-5[high]",
            harnesses: [
              { harness: "arc", eligible: true },
              { harness: "claude", eligible: true },
              { harness: "codex", eligible: true, warning: WARNED },
              { harness: "kimi", eligible: true, warning: WARNED },
              { harness: "opencode", eligible: false, code: "claude_sign_in_no_extra_usage", reason: REFUSED },
              { harness: "copilot", eligible: true, warning: WARNED },
              { harness: "antigravity", eligible: true, warning: OWN_MODELS },
            ],
          },
        };
      }
      return { ok: false };
    });

    const onChange = vi.fn();
    render(
      <ModelRoutingEditor
        showRunOn
        modelList={["anthropic/claude-fable-5[high]"]}
        onChange={onChange}
        connectedModels={MODELS}
        connectedProviders={PROVIDERS}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Run on Auto for Claude Fable" }));
    await waitFor(() =>
      expect(gatewayState.request).toHaveBeenCalledWith("routing.eligibleHarnesses", {
        entry: "anthropic/claude-fable-5[high]",
      }),
    );

    const group = screen.getByRole("radiogroup", { name: "Choose where to run Claude Fable" });
    await waitFor(() => expect(within(group).getByText(REFUSED)).toBeInTheDocument());

    // OpenCode is greyed, disabled, cannot be picked by mouse or keyboard, and shows its reason in place of its static subtitle.
    const opencode = group.querySelector<HTMLButtonElement>('[data-run-on-option="opencode"]')!;
    expect(opencode.disabled).toBe(true);
    expect(opencode.getAttribute("aria-disabled")).toBe("true");
    expect(opencode.textContent).toContain(REFUSED);
    expect(opencode.textContent).not.toContain("OpenCode coding harness");
    fireEvent.click(opencode);
    expect(onChange).not.toHaveBeenCalled();

    // Keyboard skips refused OpenCode when moving down from Kimi Code -> lands on Copilot.
    const kimi = group.querySelector<HTMLButtonElement>('[data-run-on-option="kimi"]')!;
    const copilot = group.querySelector<HTMLButtonElement>('[data-run-on-option="copilot"]')!;
    kimi.focus();
    fireEvent.keyDown(kimi, { key: "ArrowDown" });
    expect(document.activeElement).toBe(copilot);

    // Codex, Kimi Code, Copilot and Antigravity carry their exact warnings (wrapping, replacing static lines) and can be chosen.
    for (const [id, oldNote, expectedWarning] of [
      ["codex", "Codex coding harness", WARNED],
      ["kimi", "Kimi Code coding harness", WARNED],
      ["copilot", "GitHub Copilot CLI coding harness", WARNED],
      ["antigravity", "Antigravity CLI on a paired computer", OWN_MODELS],
    ] as const) {
      const btn = group.querySelector<HTMLButtonElement>(`[data-run-on-option="${id}"]`)!;
      expect(btn.disabled).toBe(false);
      expect(btn.textContent).toContain(expectedWarning);
      expect(btn.textContent).not.toContain(oldNote);
      const warnEl = btn.querySelector("[data-run-on-warning]")!;
      expect(warnEl.className).not.toContain("truncate");
      expect(btn).toHaveAccessibleName(new RegExp(expectedWarning.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    }

    // Arc and Claude Code have no warning and keep their static lines; Auto has no subtitle.
    const arc = group.querySelector<HTMLButtonElement>('[data-run-on-option="arc"]')!;
    expect(arc.textContent).toContain("Chat, agents and tools in Arc");
    expect(arc.querySelector("[data-run-on-warning]")).toBeNull();
    const claude = group.querySelector<HTMLButtonElement>('[data-run-on-option="claude"]')!;
    expect(claude.textContent).toContain("Claude Code coding harness");
    expect(claude.querySelector("[data-run-on-warning]")).toBeNull();
    const auto = group.querySelector<HTMLButtonElement>('[data-run-on-option="auto"]')!;
    expect(auto.disabled).toBe(false);
    expect(auto.textContent).toBe("Auto");

    // Picking a warned harness (Codex) still works cleanly.
    fireEvent.click(group.querySelector<HTMLButtonElement>('[data-run-on-option="codex"]')!);
    expect(onChange).toHaveBeenLastCalledWith(["anthropic/claude-fable-5[high,harness=codex]"]);
  });

  it("keeps Antigravity on offer in a rule, with the reason, when only the coder's own sign-in stops it now", async () => {
    const RESTING = "Its Google Antigravity account on studio-pc is at its limit until 12:00.";
    gatewayState.status = "connected";
    gatewayState.request.mockImplementation(async (method: string) =>
      method === "routing.eligibleHarnesses"
        ? {
            ok: true,
            payload: {
              entry: "anthropic/claude-fable-5[high]",
              harnesses: [{ harness: "antigravity", eligible: false, code: "own_sign_in_resting", reason: RESTING }],
            },
          }
        : { ok: false },
    );
    const onChange = vi.fn();
    render(
      <ModelRoutingEditor
        showRunOn
        modelList={["anthropic/claude-fable-5[high]"]}
        onChange={onChange}
        connectedModels={MODELS}
        connectedProviders={PROVIDERS}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Run on Auto for Claude Fable" }));
    const group = screen.getByRole("radiogroup", { name: "Choose where to run Claude Fable" });
    await waitFor(() => expect(within(group).getByText(RESTING)).toBeInTheDocument());
    const agy = group.querySelector<HTMLButtonElement>('[data-run-on-option="antigravity"]')!;
    expect(agy.disabled).toBe(false);
    fireEvent.click(agy);
    expect(onChange).toHaveBeenLastCalledWith(["anthropic/claude-fable-5[high,harness=antigravity]"]);
  });

  it("shows a warning word for word on whichever available harness carries it (e.g. Claude Code)", async () => {
    const CUSTOM_WARNING = "Custom runtime warning for Claude Code.";
    gatewayState.status = "connected";
    gatewayState.request.mockResolvedValue({
      ok: true,
      payload: {
        harnesses: [
          { harness: "arc", eligible: true },
          { harness: "claude", eligible: true, warning: CUSTOM_WARNING },
        ],
      },
    });

    render(
      <ModelRoutingEditor
        showRunOn
        modelList={["anthropic/claude-fable-5"]}
        onChange={vi.fn()}
        connectedModels={MODELS}
        connectedProviders={PROVIDERS}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Run on Auto for Claude Fable" }));
    const group = screen.getByRole("radiogroup", { name: "Choose where to run Claude Fable" });
    await waitFor(() => expect(within(group).getByText(CUSTOM_WARNING)).toBeInTheDocument());
    const claude = group.querySelector<HTMLButtonElement>('[data-run-on-option="claude"]')!;
    expect(claude.disabled).toBe(false);
    expect(claude.textContent).not.toContain("Claude Code coding harness");
  });

  it("keeps a saved refused harness selected with its reason, never clears it, and leaves today's menu on read failure", async () => {
    const REFUSED = "OpenCode cannot run this model.";
    gatewayState.status = "connected";
    gatewayState.request.mockResolvedValue({
      ok: true,
      payload: {
        harnesses: [
          { harness: "arc", eligible: true },
          { harness: "opencode", eligible: false, reason: REFUSED },
        ],
      },
    });

    const onChange = vi.fn();
    const { unmount } = render(
      <ModelRoutingEditor
        showRunOn
        modelList={["anthropic/claude-fable-5[high,harness=opencode]"]}
        onChange={onChange}
        connectedModels={MODELS}
        connectedProviders={PROVIDERS}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Run on OpenCode for Claude Fable" }));
    const group = screen.getByRole("radiogroup", { name: "Choose where to run Claude Fable" });
    await waitFor(() => expect(within(group).getByText(REFUSED)).toBeInTheDocument());

    const opencode = group.querySelector<HTMLButtonElement>('[data-run-on-option="opencode"]')!;
    expect(opencode.getAttribute("aria-checked")).toBe("true");
    expect(opencode.disabled).toBe(true);
    expect(onChange).not.toHaveBeenCalled();

    unmount();

    // Failed read leaves today's menu untouched (every harness selectable, no warnings/refusals).
    gatewayState.request.mockResolvedValue({ ok: false, error: { message: "check failed" } });
    const onChange2 = vi.fn();
    render(
      <ModelRoutingEditor
        showRunOn
        modelList={["openai-codex/gpt-5.6-terra"]}
        onChange={onChange2}
        connectedModels={MODELS}
        connectedProviders={PROVIDERS}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Run on Auto for GPT Terra" }));
    const group2 = screen.getByRole("radiogroup", { name: "Choose where to run GPT Terra" });
    await waitFor(() =>
      expect(gatewayState.request).toHaveBeenCalledWith("routing.eligibleHarnesses", {
        entry: "openai-codex/gpt-5.6-terra",
      }),
    );
    const opencode2 = group2.querySelector<HTMLButtonElement>('[data-run-on-option="opencode"]')!;
    expect(opencode2.disabled).toBe(false);
    expect(opencode2.textContent).toContain("OpenCode coding harness");
    expect(group2.querySelector("[data-run-on-warning]")).toBeNull();
  });

  it("reads routing.eligibleHarnesses separately for each model in a two-model rule", async () => {
    const WARNED = "On a Claude sign-in, Anthropic may charge extra usage or refuse.";
    gatewayState.status = "connected";
    gatewayState.request.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
      if (method === "routing.eligibleHarnesses") {
        if (params?.entry === "anthropic/claude-fable-5") {
          return {
            ok: true,
            payload: {
              harnesses: [{ harness: "codex", eligible: true, warning: WARNED }],
            },
          };
        }
        return {
          ok: true,
          payload: {
            harnesses: [{ harness: "codex", eligible: true }],
          },
        };
      }
      return { ok: false };
    });

    render(
      <ModelRoutingEditor
        showRunOn
        modelList={["anthropic/claude-fable-5", "openai-codex/gpt-5.6-terra"]}
        onChange={vi.fn()}
        connectedModels={MODELS}
        connectedProviders={PROVIDERS}
      />,
    );

    // First model sees Codex warning.
    fireEvent.click(screen.getByRole("button", { name: "Run on Auto for Claude Fable" }));
    const group0 = screen.getByRole("radiogroup", { name: "Choose where to run Claude Fable" });
    await waitFor(() => expect(within(group0).getByText(WARNED)).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: "Run on Auto for Claude Fable" }));

    // Second model gets its own answer with no Codex warning.
    fireEvent.click(screen.getByRole("button", { name: "Run on Auto for GPT Terra" }));
    const group1 = screen.getByRole("radiogroup", { name: "Choose where to run GPT Terra" });
    await waitFor(() =>
      expect(gatewayState.request).toHaveBeenCalledWith("routing.eligibleHarnesses", {
        entry: "openai-codex/gpt-5.6-terra",
      }),
    );
    const codex1 = group1.querySelector<HTMLButtonElement>('[data-run-on-option="codex"]')!;
    expect(codex1.textContent).toContain("Codex coding harness");
    expect(codex1.querySelector("[data-run-on-warning]")).toBeNull();
  });

  it("sends pool/agent/project context to routing.eligibleHarnesses only when the rule fixes a single pool", async () => {
    gatewayState.status = "connected";
    gatewayState.request.mockResolvedValue({
      ok: true,
      payload: { harnesses: [{ harness: "arc", eligible: true }] },
    });

    const openAndExpectParams = async (
      when: Parameters<typeof fixedRuleRunOnContext>[0],
      expected: Record<string, string>,
    ) => {
      gatewayState.request.mockClear();
      const { unmount } = render(
        <ModelRoutingEditor
          showRunOn
          runOnContext={fixedRuleRunOnContext(when)}
          modelList={["anthropic/claude-fable-5"]}
          onChange={vi.fn()}
          connectedModels={MODELS}
          connectedProviders={PROVIDERS}
        />,
      );
      fireEvent.click(screen.getByRole("button", { name: "Run on Auto for Claude Fable" }));
      await waitFor(() => expect(gatewayState.request).toHaveBeenCalledWith("routing.eligibleHarnesses", expected));
      unmount();
    };

    // Only an agent -> entry alone.
    expect(fixedRuleRunOnContext([{ provider: "agent", value: "front-desk" }])).toBeUndefined();
    await openAndExpectParams([{ provider: "agent", value: "front-desk" }], {
      entry: "anthropic/claude-fable-5",
    });

    // Only a project -> entry alone.
    expect(fixedRuleRunOnContext([{ provider: "project", value: "proj-alpha" }])).toBeUndefined();
    await openAndExpectParams([{ provider: "project", value: "proj-alpha" }], {
      entry: "anthropic/claude-fable-5",
    });

    // Fixed pool + agent -> carries both.
    const poolAndAgent = [
      { provider: "pool", value: "pool-claude" },
      { provider: "agent", value: "front-desk" },
    ];
    expect(fixedRuleRunOnContext(poolAndAgent)).toEqual({
      poolId: "pool-claude",
      agentId: "front-desk",
    });
    await openAndExpectParams(poolAndAgent, {
      entry: "anthropic/claude-fable-5",
      poolId: "pool-claude",
      agentId: "front-desk",
    });

    // Pool with `in` -> entry alone (even alongside an agent).
    const poolIn = [
      { provider: "pool", op: "in" as const, value: ["pool-a", "pool-b"] },
      { provider: "agent", value: "front-desk" },
    ];
    expect(fixedRuleRunOnContext(poolIn)).toBeUndefined();
    await openAndExpectParams(poolIn, { entry: "anthropic/claude-fable-5" });

    // Two different fixed pools -> entry alone.
    const twoPools = [
      { provider: "pool", value: "pool-a" },
      { provider: "pool", value: "pool-b" },
    ];
    expect(fixedRuleRunOnContext(twoPools)).toBeUndefined();
    await openAndExpectParams(twoPools, { entry: "anthropic/claude-fable-5" });
  });
});
