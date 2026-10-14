/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  SubagentInlineProvider,
  useSubagentInline,
} from "@/contexts/SubagentInlineContext";

const STORAGE_KEY = "player-one.ui.subagent-inline";

function PreferenceProbe() {
  const { showInline, toggle } = useSubagentInline();
  return (
    <button type="button" onClick={toggle}>
      {showInline ? "Shown" : "Hidden"}
    </button>
  );
}

function renderPreference() {
  return render(
    <SubagentInlineProvider>
      <PreferenceProbe />
    </SubagentInlineProvider>,
  );
}

beforeEach(() => {
  window.localStorage.clear();
});

afterEach(() => {
  cleanup();
});

describe("SubagentInlineProvider", () => {
  it("hides sub-agent chats by default", () => {
    renderPreference();

    expect(screen.getByRole("button", { name: "Hidden" })).toBeInTheDocument();
    expect(window.localStorage.getItem(STORAGE_KEY)).toBe("false");
  });

  it("preserves an existing visible preference", () => {
    window.localStorage.setItem(STORAGE_KEY, "true");

    renderPreference();

    expect(screen.getByRole("button", { name: "Shown" })).toBeInTheDocument();
  });

  it("persists an explicit change", () => {
    renderPreference();

    fireEvent.click(screen.getByRole("button", { name: "Hidden" }));

    expect(screen.getByRole("button", { name: "Shown" })).toBeInTheDocument();
    expect(window.localStorage.getItem(STORAGE_KEY)).toBe("true");
  });
});
