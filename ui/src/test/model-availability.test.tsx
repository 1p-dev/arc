import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

const accounts = vi.hoisted(() => ({ data: null as unknown }));
vi.mock("@/gateway/jobsApi", () => ({
  useProviderAccounts: () => ({ data: accounts.data, loading: false, refetch: vi.fn() }),
  useProviderUsage: () => ({ data: null, loading: false, refreshing: false, error: null, refetch: vi.fn() }),
}));

import { ModelPickerModal } from "@/components/ModelPickerModal";
import { ModelRoutingEditor } from "@/components/ModelRoutingEditor";
import {
  availabilityPresentation,
  formatAvailabilityUntil,
  nearestAvailabilityDeadline,
  resolveChainEntryState,
  routingFlagChip,
  type ModelAvailabilityInfo,
} from "@/lib/modelAvailability";
import type { ModelChoice } from "@/monitors/hooks";

const NOW = 1_700_000_000_000;

describe("availabilityPresentation (ruling 23)", () => {
  it("returns null with no annotation and for a spent timed window", () => {
    expect(availabilityPresentation(undefined, NOW)).toBeNull();
    const spent: ModelAvailabilityInfo = {
      state: "cooled",
      level: "account",
      reason: "cooled",
      source: "automatic",
      until: NOW - 1,
    };
    // Read-side derivation: `until <= now` blocks nothing, no expiry event.
    expect(availabilityPresentation(spent, NOW)).toBeNull();
  });

  it("operator states read STRONG (red/white) and make the row unusable", () => {
    const ignored = availabilityPresentation(
      { state: "unavailable", level: "model", reason: "model_ignored", source: "operator" },
      NOW,
    );
    expect(ignored?.chip?.text).toBe("Ignored");
    expect(ignored?.chip?.tone).toBe("intent");
    expect(ignored?.unusable).toBe(true);

    const off = availabilityPresentation(
      {
        state: "unavailable",
        level: "account",
        reason: "account_disabled",
        source: "operator",
        until: NOW + 3_600_000,
      },
      NOW,
    );
    expect(off?.chip?.text).toBe(`Off until ${formatAvailabilityUntil(NOW + 3_600_000)}`);
    expect(off?.chip?.tone).toBe("intent");
    expect(off?.unusable).toBe(true);
  });

  it("automatic states read broken and stay selectable (manual-override doctrine)", () => {
    const cooled = availabilityPresentation(
      { state: "cooled", level: "account", reason: "cooled", source: "automatic", until: NOW + 60_000 },
      NOW,
    );
    expect(cooled?.chip?.text).toBe(`Cooling until ${formatAvailabilityUntil(NOW + 60_000)}`);
    expect(cooled?.chip?.tone).toBe("automatic");
    expect(cooled?.unusable).toBe(false);

    const locked = availabilityPresentation(
      { state: "unavailable", level: "account", reason: "account_disabled", source: "automatic" },
      NOW,
    );
    expect(locked?.chip?.text).toBe("Locked");
    expect(locked?.chip?.tone).toBe("automatic");
    expect(locked?.unusable).toBe(false);
  });

  it("reports a switched-off provider at the top of the ladder", () => {
    // #488: provider intent is now a first-class reason rather than a
    // discrepancy notice, and it outranks the narrower levels.
    const off = availabilityPresentation(
      { state: "unavailable", level: "provider", reason: "provider_disabled", source: "operator" },
      NOW,
    );
    expect(off?.chip?.text).toBe("Off");
    expect(off?.chip?.tone).toBe("intent");
    expect(off?.unusable).toBe(true);
  });

  it("sends the operator to Admin → Accounts & Pools, the page that holds the switches, never to a Settings page", () => {
    const titles = [
      { level: "provider", reason: "provider_disabled", source: "operator" },
      { level: "account", reason: "account_disabled", source: "operator" },
      { level: "account", reason: "account_disabled", source: "automatic" },
    ].map(
      (annotation) =>
        availabilityPresentation({ state: "unavailable", ...annotation } as ModelAvailabilityInfo, NOW)?.chip?.title ?? "",
    );
    for (const title of titles) {
      expect(title).toContain("Admin → Accounts & Pools");
      expect(title).not.toContain("Settings");
    }
  });

  it("routingFlagChip splits the model level by cause: operator intent red, automatic amber", () => {
    // One word in two tones was the collision {a21} found; "Ignored" on a
    // catalogue miss also blamed a choice nobody made. Operator ruled intent
    // reads red/white, automatic stays amber.
    const ignored = routingFlagChip("operator_ignored");
    expect(ignored.text).toBe("Ignored");
    expect(ignored.tone).toBe("intent");

    const notFound = routingFlagChip("model_not_found");
    expect(notFound.text).toBe("Unavailable");
    expect(notFound.tone).toBe("automatic");

    const notInCatalog = routingFlagChip("not_in_catalog");
    expect(notInCatalog.text).toBe("Unavailable");
    expect(notInCatalog.tone).toBe("automatic");

    // Same word, but three distinct fixes -- the titles must not collapse.
    expect(notFound.title).not.toBe(notInCatalog.title);
    expect(notFound.title).toContain("not found");
    expect(notInCatalog.title).toContain("catalogue");
  });

  it("nearestAvailabilityDeadline picks the earliest future until only", () => {
    const annotations: (ModelAvailabilityInfo | undefined)[] = [
      undefined,
      { state: "cooled", reason: "cooled", source: "automatic", until: NOW + 90_000 },
      { state: "cooled", reason: "cooled", source: "automatic", until: NOW + 30_000 },
      { state: "cooled", reason: "cooled", source: "automatic", until: NOW - 5 },
    ];
    expect(nearestAvailabilityDeadline(annotations, NOW)).toBe(NOW + 30_000);
    expect(nearestAvailabilityDeadline([undefined], NOW)).toBeNull();
  });
});

describe("ModelRoutingEditor availability pills", () => {
  const futureUntil = Date.now() + 3_600_000;
  const MODELS: ModelChoice[] = [
    {
      id: "claude-fable-5",
      name: "Claude Fable",
      provider: "anthropic",
      availability: {
        state: "unavailable",
        level: "account",
        reason: "account_disabled",
        source: "operator",
        until: futureUntil,
      },
    },
    {
      id: "gpt-5.6-terra",
      name: "GPT Terra",
      provider: "openai-codex",
      availability: {
        state: "unavailable",
        level: "model",
        reason: "model_ignored",
        source: "operator",
      },
    },
  ];

  it("renders the routing flag pill by cause: an operator ignore is red, a catalogue miss is amber", () => {
    render(
      <ModelRoutingEditor
        modelList={["anthropic/claude-fable-5", "openai-codex/gpt-5.6-terra"]}
        onChange={vi.fn()}
        connectedModels={[
          { id: "claude-fable-5", name: "Claude Fable", provider: "anthropic" },
          { id: "gpt-5.6-terra", name: "GPT Terra", provider: "openai-codex" },
        ]}
        unavailableModels={[
          { modelKey: "anthropic/claude-fable-5", reason: "operator_ignored" },
          { modelKey: "openai-codex/gpt-5.6-terra", reason: "not_in_catalog" },
        ]}
      />,
    );

    // Operator intent: STRONG -- red ground, white text (operator's ruling).
    const ignored = screen.getByText("Ignored");
    expect(ignored.className).toContain("bg-destructive");
    expect(ignored.className).toContain("text-destructive-foreground");
    expect(ignored.className).not.toContain("amber");

    // Automatic drop: amber, and NOT called "Ignored" — nobody chose it.
    const unavailable = screen.getByText("Unavailable");
    expect(unavailable.className).toContain("amber");
  });

  it("shows account-level chips, leaves the model level to the flag pill, and keeps the intent marker", () => {
    render(
      <ModelRoutingEditor
        modelList={["anthropic/claude-fable-5", "openai-codex/gpt-5.6-terra"]}
        onChange={vi.fn()}
        connectedModels={MODELS}
      />,
    );

    // Account arm: the operator's "Off until" pill renders.
    expect(screen.getByText(`Off until ${formatAvailabilityUntil(futureUntil)}`)).toBeInTheDocument();
    // Model arm: NO availability chip -- that level belongs to the routing
    // flags' own "Ignored" pill (absent here because no flags were passed).
    expect(screen.queryByText("Ignored")).not.toBeInTheDocument();

  });
});

describe("ModelPickerModal availability display (admin picker)", () => {
  const offUntil = Date.now() + 3_600_000;
  const MODELS: ModelChoice[] = [
    {
      id: "claude-opus-5",
      name: "Claude Opus",
      provider: "anthropic",
      availability: {
        state: "unavailable",
        level: "account",
        reason: "account_disabled",
        source: "operator",
        until: offUntil,
      },
    },
  ];

  it("greys the card while leaving selection untouched", () => {
    const onSelect = vi.fn();
    render(<ModelPickerModal models={MODELS} onSelect={onSelect} onClose={vi.fn()} />);

    const row = screen.getByRole("button", { name: /Use Claude Opus/i });
    expect(row.className).toContain("bg-muted/40");
    expect(row.className).toContain("text-muted-foreground");
    // Muted, not dimmed: opacity would wash out the red label with the row.
    expect(row.className).not.toContain("opacity-");
    // Greyed says "not serving right now"; it must not say "not choosable".
    expect(row).not.toBeDisabled();
    fireEvent.click(row);
    expect(onSelect).toHaveBeenCalledWith("anthropic/claude-opus-5");
  });

  it("names an off state but still lets the operator pick it", () => {
    const onSelect = vi.fn();
    render(
      <ModelPickerModal models={MODELS} onSelect={onSelect} onClose={vi.fn()} />,
    );

    // The truth is named, in the operator-intent tone (red ground, white text).
    const chip = screen.getByText(`Off until ${formatAvailabilityUntil(offUntil)}`);
    expect(chip).toBeInTheDocument();
    expect(chip.className).toContain("bg-destructive");
    expect(chip.className).toContain("text-destructive-foreground");

    // ...and the row is NOT blocked. This picker configures routing chains and
    // admin choices, where picking a currently-off model is legitimate; only
    // the chat composer picker, which starts a run now, refuses.
    const row = screen.getByRole("button", { name: /Use Claude Opus/i });
    expect(row).not.toBeDisabled();
    fireEvent.click(row);
    expect(onSelect).toHaveBeenCalledWith("anthropic/claude-opus-5");
  });
});

describe("resolveChainEntryState — one source for the rows and the summary above them", () => {
  // The operator's case, exactly: a Default chain whose banner announced "2
  // models ... are being ignored" over FOUR visibly unusable rows, because the
  // banner counted route-compile flags and the rows told the whole family
  // truth. Both now count through this function, so the two cannot drift.
  const NOW_MS = 1_700_000_000_000;
  const OFF: ModelAvailabilityInfo = {
    state: "unavailable",
    level: "account",
    reason: "account_disabled",
    source: "operator",
  };
  const MODELS: ModelChoice[] = [
    { id: "gpt-5.6-terra", name: "Terra", provider: "openai-codex" },
    { id: "grok-4.6", name: "Grok", provider: "xai" },
    { id: "claude-opus-5", name: "Opus", provider: "anthropic", availability: OFF },
    { id: "claude-fable-5", name: "Fable", provider: "anthropic", availability: OFF },
  ];
  const FLAGS = [
    { modelKey: "openai-codex/gpt-5.6-terra", reason: "operator_ignored" as const },
    { modelKey: "xai/grok-4.6", reason: "operator_ignored" as const },
  ];
  const CHAIN = [
    "openai-codex/gpt-5.6-terra",
    "xai/grok-4.6",
    "anthropic/claude-opus-5",
    "anthropic/claude-fable-5",
  ];

  const states = () =>
    CHAIN.map((ref) => resolveChainEntryState({ ref, models: MODELS, flags: FLAGS, now: NOW_MS }));

  it("counts every unusable entry, not just the model-level flags", () => {
    const blocked = states().filter((s) => s.blocked);
    expect(blocked).toHaveLength(4); // the operator counted four; so does the banner now
    expect(blocked.filter((s) => s.summary === "ignored")).toHaveLength(2);
    expect(blocked.filter((s) => s.summary === "off")).toHaveLength(2);
  });

  it("gives every counted entry a chip, so the number always matches the rows", () => {
    for (const state of states()) {
      expect(state.blocked || state.cooling).toBe(true);
      expect(state.chips.length).toBeGreaterThan(0);
    }
  });

  it("separates a recovering cooldown from a blocker — it will serve again", () => {
    const cooled = resolveChainEntryState({
      ref: "anthropic/claude-opus-5",
      models: [
        {
          provider: "anthropic",
          id: "claude-opus-5",
          availability: {
            state: "cooled",
            level: "account",
            reason: "cooled",
            source: "automatic",
            until: NOW_MS + 60_000,
          },
        },
      ],
      now: NOW_MS,
    });
    expect(cooled.blocked).toBe(false);
    expect(cooled.cooling).toBe(true);
    expect(cooled.summary).toBe("cooling");
  });

  it("reports the model level once — the flag pill owns it, not the annotation", () => {
    const both = resolveChainEntryState({
      ref: "xai/grok-4.6",
      models: [
        {
          provider: "xai",
          id: "grok-4.6",
          availability: { state: "unavailable", level: "model", reason: "model_ignored", source: "operator" },
        },
      ],
      flags: [{ modelKey: "xai/grok-4.6", reason: "operator_ignored" }],
      now: NOW_MS,
    });
    expect(both.chips).toHaveLength(1);
    expect(both.chips[0].text).toBe("Ignored");
  });

  it("says nothing about a healthy entry", () => {
    const clean = resolveChainEntryState({
      ref: "anthropic/claude-opus-5",
      models: [{ provider: "anthropic", id: "claude-opus-5" }],
      now: NOW_MS,
    });
    expect(clean).toEqual({ chips: [], unavailable: false, blocked: false, cooling: false, summary: undefined });
  });
});

describe("chain row opens model info (operator: remove the ⓘ, click the row)", () => {
  const MODELS: ModelChoice[] = [
    { id: "claude-fable-5", name: "Claude Fable", provider: "anthropic", tagline: "Fast and clever" },
  ];

  it("opens the modal from the row body, and no ⓘ button remains", () => {
    render(
      <ModelRoutingEditor
        modelList={["anthropic/claude-fable-5"]}
        onChange={vi.fn()}
        connectedModels={MODELS}
      />,
    );

    // The ⓘ is gone -- the operator asked for it removed, not hidden. Its
    // accessible name was exactly "Model information"; the row's is
    // "<model>: details", so match the old one exactly rather than by suffix
    // (a loose pattern matches the row and asserts nothing).
    expect(screen.queryByRole("button", { name: "Model information" })).toBeNull();

    const row = screen.getByRole("button", { name: "Claude Fable: details" });
    fireEvent.click(row);
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  it("keeps a keyboard route now that the ⓘ is gone", () => {
    render(
      <ModelRoutingEditor
        modelList={["anthropic/claude-fable-5"]}
        onChange={vi.fn()}
        connectedModels={MODELS}
      />,
    );

    const row = screen.getByRole("button", { name: "Claude Fable: details" });
    // Focusable, and Enter activates it -- the ⓘ used to be the only way in
    // without a mouse, so losing this would be a silent accessibility loss.
    expect(row).toHaveAttribute("tabIndex", "0");
    fireEvent.keyDown(row, { key: "Enter" });
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  it("does not hijack the drag handle or the trailing buttons", () => {
    const onChange = vi.fn();
    render(
      <ModelRoutingEditor
        modelList={["anthropic/claude-fable-5", "openai/gpt-x"]}
        onChange={onChange}
        connectedModels={[...MODELS, { id: "gpt-x", name: "GPT X", provider: "openai" }]}
      />,
    );

    // The grip sits OUTSIDE the click region (the operator's "past the
    // draggable left area"), so it must not open the modal.
    fireEvent.click(screen.getAllByLabelText(/^Reorder /)[0]);
    expect(screen.queryByRole("dialog")).toBeNull();

    // A trailing action still does its own job rather than opening info.
    fireEvent.click(screen.getByRole("button", { name: "Remove from order: Claude Fable" }));
    expect(onChange).toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});

describe("config surfaces grey an unavailable entry but keep it usable", () => {
  // Operator, on the admin picker: "Maybe it should be grayed as well though —
  // when off etc. But still selectable?" And on the routes view: the badges
  // are right but there is "no graying anywhere". One treatment, both places.
  const NOW_MS = 1_700_000_000_000;

  it("marks blocked AND recovering entries as unavailable — both stop it serving now", () => {
    const off = resolveChainEntryState({
      ref: "anthropic/claude-opus-5",
      models: [
        {
          provider: "anthropic",
          id: "claude-opus-5",
          availability: { state: "unavailable", level: "account", reason: "account_disabled", source: "operator" },
        },
      ],
      now: NOW_MS,
    });
    expect(off.unavailable).toBe(true);
    expect(off.blocked).toBe(true);

    const cooling = resolveChainEntryState({
      ref: "anthropic/claude-opus-5",
      models: [
        {
          provider: "anthropic",
          id: "claude-opus-5",
          availability: { state: "cooled", level: "account", reason: "cooled", source: "automatic", until: NOW_MS + 60_000 },
        },
      ],
      now: NOW_MS,
    });
    // Greying covers cooling; the chain SUMMARY still does not count it as a
    // blocker, because it recovers unaided. Two questions, two answers.
    expect(cooling.unavailable).toBe(true);
    expect(cooling.blocked).toBe(false);
  });

  it("does not grey a provider-intent-off model that still serves", () => {
    const stillServes = resolveChainEntryState({
      ref: "anthropic/claude-opus-5",
      models: [
        {
          provider: "anthropic",
          id: "claude-opus-5",
          availability: { state: "available" },
        },
      ],
      now: NOW_MS,
    });
    expect(stillServes.unavailable).toBe(false);
  });

  it("greys the routes row, keeps it editable, and does not dim the label chips", () => {
    render(
      <ModelRoutingEditor
        modelList={["anthropic/claude-fable-5"]}
        onChange={vi.fn()}
        connectedModels={[
          {
            id: "claude-fable-5",
            name: "Claude Fable",
            provider: "anthropic",
            availability: { state: "unavailable", level: "account", reason: "account_disabled", source: "operator" },
          },
        ]}
      />,
    );

    // The row now also carries a thinking-level select whose vocabulary
    // includes an "Off" option, so the availability chip is addressed by its
    // own element rather than by text alone.
    const chip = screen.getByText("Off", { selector: "span" });
    const row = chip.closest(".group");
    expect(row?.className).toContain("bg-muted/40");
    expect(row?.className).toContain("text-muted-foreground");
    // Muting, never opacity: the chip that says WHY must stay legible.
    expect(row?.className).not.toContain("opacity-");
    expect(chip.className).toContain("bg-destructive");

    // Still fully editable -- the row's own controls are untouched.
    expect(screen.getByLabelText(/^Reorder /)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Claude Fable: details" })).toBeInTheDocument();
  });
});

describe("a model's cooling badge sits in the row's right-hand cluster", () => {
  it("is on the name's line, just before the effort control, and not on a line under the row", () => {
    render(
      <ModelRoutingEditor
        modelList={["openai/gpt-6-sol"]}
        onChange={vi.fn()}
        connectedModels={[
          {
            id: "gpt-6-sol",
            name: "GPT-6 Sol",
            provider: "openai",
            effort: { levels: ["off", "low", "high"], native: "off", default: "high" },
            availability: { state: "cooled", level: "account", reason: "cooled", source: "automatic", until: Date.now() + 3_600_000 },
          },
        ]}
      />,
    );
    const badge = screen.getByText(/^Cooling until /, { selector: "span" });
    const group = badge.closest("[data-row-badges]") as HTMLElement;
    const cluster = group.parentElement as HTMLElement;
    const row = badge.closest("[data-routing-row]") as HTMLElement;
    // Beside the effort control in the cluster, ahead of it, and not in the note block under the row.
    const effort = within(cluster).getByRole("button", { name: /effort|thinking/i });
    expect(group.compareDocumentPosition(effort) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(cluster.className).toContain("ml-auto");
    expect(row.querySelector("[class*='pl-[4.5rem]']")?.textContent ?? "").not.toContain("Cooling");
    // Same compact size as before.
    expect(badge.className).toContain("text-[10px]");
  });
});

describe("every order row shows how it bills", () => {
  it("a model the list lacks still shows its account's phrase: Pay per use for an API key such as Kimi", () => {
    render(
      <ModelRoutingEditor
        modelList={["moonshot/kimi-k3"]}
        onChange={vi.fn()}
        connectedModels={[]}
        connectedProviders={[{ provider: "moonshot", source: "profile", type: "api_key", billing: "pay_per_use" }]}
      />,
    );
    expect(document.querySelector("[data-billing='pay_per_use']")).toHaveTextContent("Pay per use");
  });

  it("the model's own phrase wins over the account's", () => {
    render(
      <ModelRoutingEditor
        modelList={["openai/gpt-6-sol"]}
        onChange={vi.fn()}
        connectedModels={[{ id: "gpt-6-sol", name: "GPT-6 Sol", provider: "openai", billing: "in_your_plan" } as never]}
        connectedProviders={[{ provider: "openai", source: "profile", billing: "pay_per_use" }]}
      />,
    );
    expect(document.querySelector("[data-billing]")?.getAttribute("data-billing")).toBe("in_your_plan");
  });

  it("taking a model out of the order is a minus, labelled Remove from order, not a bin", () => {
    render(<ModelRoutingEditor modelList={["openai/gpt-6-sol"]} onChange={vi.fn()} connectedModels={[]} />);
    const button = screen.getByRole("button", { name: "Remove from order: GPT 6 SOL" });
    expect(button).toHaveAttribute("title", "Remove from order");
    expect(button.querySelector("svg.lucide-minus")).not.toBeNull();
    expect(button.querySelector("svg.lucide-trash-2")).toBeNull();
  });
});

describe("availability tags come first in a tag list", () => {
  // Operator: "always put off and ignored as the first tag in the list not
  // 'recommended ignored' but more like 'ignored recommended subscription'".
  // A tag that changes whether the thing serves outranks tags describing it.
  const OFF = {
    state: "unavailable" as const,
    level: "account" as const,
    reason: "account_disabled" as const,
    source: "operator" as const,
  };

  // Query document.body, not the render container: ModelPickerModal portals
  // itself out, so a container-scoped query finds an empty tree and would
  // "pass" an ordering assertion by matching nothing.
  function tagOrder(): string[] {
    return Array.from(document.body.querySelectorAll("span"))
      .map((el) => el.textContent?.trim() ?? "")
      .filter((text) => text === "Off" || text === "Recommended" || text === "Primary");
  }

  it("puts Off before Recommended in the admin picker", () => {
    render(
      <ModelPickerModal
        models={[
          {
            id: "claude-opus-5",
            name: "Claude Opus",
            provider: "anthropic",
            recommended: true,
            availability: OFF,
          },
        ]}
        onSelect={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect(tagOrder()).toEqual(["Off", "Recommended"]);
  });

  it("puts Off first on a routes row, where the rank says which model leads", () => {
    render(
      <ModelRoutingEditor
        modelList={["anthropic/claude-opus-5"]}
        onChange={vi.fn()}
        connectedModels={[
          { id: "claude-opus-5", name: "Claude Opus", provider: "anthropic", availability: OFF },
        ]}
      />,
    );
    // The routing list numbers its rows, so no "Primary" tag repeats the first place.
    expect(tagOrder()).toEqual(["Off"]);
  });
});

describe("admin picker group header says Off when every account is off", () => {
  // Operator: "when a provider is off we can show the 'off' label in the
  // header of the model selector in admin too" -- and, on what "off" means,
  // "ie, all accounts are off". Same derivation the main header dropdown
  // uses to drop such a provider from the glance.
  const MODELS: ModelChoice[] = [
    { id: "claude-opus-5", name: "Claude Opus", provider: "anthropic" },
    { id: "claude-fable-5", name: "Claude Fable", provider: "anthropic" },
  ];
  // Permanent is `until: null` on the wire, never an absent field:
  // isDisableStanding tests for null explicitly, so a fixture that omits
  // `until` describes an account that is NOT disabled.
  const disabledAt = { setAt: Date.now() - 1000, until: null };

  function headerChips(): string[] {
    return Array.from(document.body.querySelectorAll("span"))
      .map((el) => el.textContent?.trim() ?? "")
      .filter((text) => text === "Off");
  }

  it("labels the group when every account is operator-off", () => {
    accounts.data = {
      byProfile: {
        "anthropic:work": { provider: "anthropic", disabled: disabledAt },
        "anthropic:home": { provider: "anthropic", disabled: disabledAt },
      },
    };
    render(<ModelPickerModal models={MODELS} onSelect={vi.fn()} onClose={vi.fn()} />);
    expect(headerChips()).toHaveLength(1);
  });

  it("says nothing while ONE account is still on — the provider still serves", () => {
    accounts.data = {
      byProfile: {
        "anthropic:work": { provider: "anthropic", disabled: disabledAt },
        "anthropic:home": { provider: "anthropic" },
      },
    };
    render(<ModelPickerModal models={MODELS} onSelect={vi.fn()} onClose={vi.fn()} />);
    expect(headerChips()).toHaveLength(0);
  });

  it("says nothing when a timed disable has lapsed", () => {
    accounts.data = {
      byProfile: {
        "anthropic:work": { provider: "anthropic", disabled: { setAt: Date.now() - 10_000, until: Date.now() - 1 } },
      },
    };
    render(<ModelPickerModal models={MODELS} onSelect={vi.fn()} onClose={vi.fn()} />);
    expect(headerChips()).toHaveLength(0);
  });
});
