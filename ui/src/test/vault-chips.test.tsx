/** @vitest-environment jsdom */

// An item's tags and aliases show each value once (the Vault page, 2026-11-15):
// the runtime's own writers store a provider's name as both a tag and an alias,
// and the page used to draw it twice.

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { vaultChips } from "@/components/settings/vault/vault-chips";
import { VaultChipButton } from "@/components/settings/vault/vault-ui";

afterEach(() => cleanup());

describe("vaultChips", () => {
  it("shows a value that is a tag and an alias once, as the tag", () => {
    const chips = vaultChips({
      tags: ["provider", "1p-provider", "model-provider"],
      aliases: ["1p-provider", "1p-provider:default", "1p-provider api key"],
    });
    expect(chips.map((chip) => chip.value)).toEqual([
      "provider",
      "1p-provider",
      "model-provider",
      "1p-provider:default",
      "1p-provider api key",
    ]);
    expect(chips.map((chip) => chip.alias)).toEqual([false, false, false, true, true]);
    expect(chips.filter((chip) => chip.alsoAlias).map((chip) => chip.value)).toEqual(["1p-provider"]);
  });

  it("drops repeats inside a list, ignoring case and surrounding spaces, and empty values", () => {
    const chips = vaultChips({
      tags: ["OpenAI", " openai ", "billing", "  "],
      aliases: ["OPENAI_API_KEY", "openai_api_key", "BILLING", ""],
    });
    expect(chips.map((chip) => chip.value)).toEqual(["OpenAI", "billing", "OPENAI_API_KEY"]);
    expect(chips.find((chip) => chip.value === "billing")?.alsoAlias).toBe(true);
    expect(chips.find((chip) => chip.value === "OPENAI_API_KEY")?.alsoAlias).toBe(false);
  });
});

describe("VaultChipButton", () => {
  it("tells a screen reader and the tooltip that a tag is also an alias, and searches by its value", () => {
    const onSearch = vi.fn();
    const [chip] = vaultChips({ tags: ["1p-provider"], aliases: ["1p-provider"] });
    render(<VaultChipButton chip={chip} onSearch={onSearch} />);
    const button = screen.getByRole("button", { name: /1p-provider.*also an alias/ });
    expect(button).toHaveAttribute("title", "Search for 1p-provider (also an alias)");
    fireEvent.click(button);
    expect(onSearch).toHaveBeenCalledWith("1p-provider");
  });

  it("adds no note to a value that is only a tag", () => {
    const [chip] = vaultChips({ tags: ["openai"], aliases: [] });
    render(<VaultChipButton chip={chip} onSearch={() => undefined} />);
    expect(screen.getByRole("button", { name: "openai" })).toHaveAttribute("title", "Search for openai");
  });
});
