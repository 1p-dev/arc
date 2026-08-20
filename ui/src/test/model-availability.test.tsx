import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { ModelPickerModal } from "@/components/ModelPickerModal";
import { ModelRoutingEditor } from "@/components/ModelRoutingEditor";
import {
  availabilityPresentation,
  formatAvailabilityUntil,
  nearestAvailabilityDeadline,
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

  it("the provider intent-off marker rides any state, including available", () => {
    const alone = availabilityPresentation({ state: "available", providerIntentOff: true }, NOW);
    expect(alone?.chip).toBeNull();
    expect(alone?.intentChip?.text).toBe("Provider off");
    expect(alone?.intentChip?.tone).toBe("intent");
    expect(alone?.unusable).toBe(false);

    const withBlock = availabilityPresentation(
      {
        state: "unavailable",
        level: "model",
        reason: "model_ignored",
        source: "operator",
        providerIntentOff: true,
      },
      NOW,
    );
    expect(withBlock?.chip?.text).toBe("Ignored");
    expect(withBlock?.intentChip?.text).toBe("Provider off");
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
        providerIntentOff: true,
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
    // The provider intent-off marker still rides.
    expect(screen.getByText("Provider off")).toBeInTheDocument();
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
