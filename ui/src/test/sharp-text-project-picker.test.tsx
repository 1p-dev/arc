/** @vitest-environment jsdom */

/** Text dimmed by opacity is drawn greyscale on Windows, so "Move to project…" greys the chat's own project by colour. */
import { render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";

vi.mock("@/contexts/ProjectContext", () => ({ useProject: () => ({ pinnedProjectIds: new Set<string>() }) }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => true }));

import { ProjectPickerPanel } from "@/components/ProjectPicker";

it("greys the chat's own project by colour, name and glyph, and not by opacity", () => {
  const projects = [{ id: "harbour", name: "Harbour", parentId: null }, { id: "quay", name: "Quay", parentId: "harbour" }];
  render(<ProjectPickerPanel projects={projects} excludeIds={["harbour"]} onChange={vi.fn()} onRequestClose={vi.fn()} />);
  const own = screen.getByRole("button", { name: "Harbour" });
  expect(own).toBeDisabled();
  for (const part of [own, ...own.querySelectorAll("*")]) expect(part.getAttribute("class") ?? "").not.toMatch(/(^|\s)opacity-/);
  expect(screen.getByText("Harbour")).toHaveClass("text-muted-foreground");
  expect(own.querySelector(".text-brand-icon")).toBeNull();
  // It still looks unlike a project that can be chosen.
  expect(screen.getByText("Quay")).toHaveClass("text-foreground");
  expect(screen.getByRole("button", { name: "Quay" }).querySelector(".text-brand-icon")).not.toBeNull();
});
