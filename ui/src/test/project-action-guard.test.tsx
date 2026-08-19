/** @vitest-environment jsdom */

import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const projectState = vi.hoisted(() => ({ enabled: true, allProjects: false, ready: true }));

vi.mock("@/contexts/ProjectContext", () => ({ useProject: () => projectState }));

import { TooltipProvider } from "@/components/ui/tooltip";
import {
  PROJECT_ACTION_DISABLED_REASON,
  PROJECT_CREATE_DISABLED_REASON,
  useProjectActionGuard,
} from "@/hooks/useProjectActionGuard";
import { ProjectActionGuardTooltip } from "@/components/ProjectActionGuardTooltip";

function Probe({ kind = "write" }: { kind?: "create" | "write" }) {
  const guard = useProjectActionGuard(kind);
  return (
    <ProjectActionGuardTooltip reason={guard.reason}>
      <button disabled={guard.disabled}>Save</button>
    </ProjectActionGuardTooltip>
  );
}

function renderProbe(kind?: "create" | "write") {
  return render(<TooltipProvider delayDuration={0}><Probe kind={kind} /></TooltipProvider>);
}

beforeEach(() => {
  projectState.enabled = true;
  projectState.allProjects = false;
  projectState.ready = true;
});

describe("useProjectActionGuard", () => {
  it.each([
    ["create", PROJECT_CREATE_DISABLED_REASON],
    ["write", PROJECT_ACTION_DISABLED_REASON],
  ] as const)("disables %s actions in All projects with an accessible reason", async (kind, reason) => {
    projectState.allProjects = true;
    renderProbe(kind);

    const button = screen.getByRole("button", { name: "Save" });
    expect(button).toBeDisabled();
    const tooltipTrigger = button.parentElement;
    expect(tooltipTrigger).toHaveAttribute("tabindex", "0");
    fireEvent.focus(tooltipTrigger!);
    expect(await screen.findByRole("tooltip")).toHaveTextContent(reason);
  });

  it("re-enables actions in a concrete project", () => {
    renderProbe();
    expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();
  });

  it("preserves legacy global actions when Projects is unavailable", () => {
    projectState.enabled = false;
    projectState.allProjects = true;
    renderProbe("create");
    expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();
  });

  it("disables without stale project copy while project scope is unresolved", () => {
    projectState.ready = false;
    renderProbe("create");

    const button = screen.getByRole("button", { name: "Save" });
    expect(button).toBeDisabled();
    expect(button.parentElement).not.toHaveAttribute("tabindex", "0");
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
  });
});
