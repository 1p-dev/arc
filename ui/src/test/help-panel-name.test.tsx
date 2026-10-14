/** @vitest-environment jsdom */
/**
 * What the side panel is called to a customer.
 *
 * The operator ruled on 2026-09-02 that the panel is "Help". Nothing internal
 * moved with it: the directory, the surface kind, the site-context markers,
 * the routes and the RPCs are all still site-assist, so the only thing pinned
 * here is the text a customer reads. The last case is the guard -- the name
 * was spread across three dozen files, and one page written from an old
 * example is all it takes for the retired name to come back.
 */
import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { globSync, readFileSync } from "node:fs";

const state = vi.hoisted(() => ({
  isOpen: false,
  isMobile: false,
  open: vi.fn(),
  openWithPrompt: vi.fn(),
  definition: {
    id: "generic",
    title: "Player One",
    hidden: false,
    coverage: { level: "generic" as string },
    prompts: [] as unknown[],
  },
}));

vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => state.isMobile }));
vi.mock("@/site-assist/SiteAssistContext", () => ({
  useSiteAssist: () => ({
    isOpen: state.isOpen,
    open: state.open,
    openWithPrompt: state.openWithPrompt,
    activeDefinition: state.definition,
  }),
}));

import SiteAssistButton from "@/site-assist/SiteAssistButton";
import { AssistExplainButton } from "@/site-assist/AssistPrompt";
import { GENERIC_ASSIST_DEFINITION } from "@/site-assist/schema";

/** Built in pieces so this file can scan itself for the retired name. */
const RETIRED_NAME = ["Player One", "Support"].join(" ");

function renderButton(path: string, definition: Partial<typeof state.definition> = {}) {
  state.definition = { ...state.definition, ...definition };
  return render(
    <MemoryRouter initialEntries={[path]}>
      <SiteAssistButton />
    </MemoryRouter>,
  );
}

describe("the help panel is called Help", () => {
  it("names the floating opener on an uncovered page", () => {
    renderButton("/dashboard", { title: "Player One", coverage: { level: "generic" } });
    expect(screen.getByRole("button")).toHaveAttribute("title", "Help");
  });

  it("names the floating opener after the page it helps with", () => {
    renderButton("/manage/vault", { title: "Vault", coverage: { level: "info" } });
    expect(screen.getByRole("button")).toHaveAttribute("title", "Help: Vault");
  });

  it("labels the Admin edge tab for a screen reader", () => {
    renderButton("/admin/vault", { title: "Vault", coverage: { level: "info" } });
    expect(screen.getByRole("button", { name: "Open Help" })).toHaveAttribute(
      "title",
      "Help: Vault",
    );
  });

  it("heads the uncovered panel with the same name", () => {
    expect(GENERIC_ASSIST_DEFINITION.panel?.title).toBe("Help");
  });

  it("offers help with the page from the explain pill", () => {
    render(<AssistExplainButton prompt="Explain what workspaces are." />);
    expect(screen.getByRole("button", { name: /explain more/i })).toHaveAttribute(
      "title",
      "Help with this page",
    );
  });

  it("leaves the retired name nowhere in the UI", () => {
    const offenders = globSync("src/**/*.{ts,tsx,css,html}").filter((file) =>
      readFileSync(file, "utf8").includes(RETIRED_NAME),
    );
    expect(offenders).toEqual([]);
  });
});
