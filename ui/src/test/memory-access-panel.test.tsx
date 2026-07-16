/** @vitest-environment jsdom */

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  gateway: { request: vi.fn() },
  getGlobal: vi.fn(),
  setGlobal: vi.fn(),
}));

vi.mock("@/monitors/memory-systems", async (importOriginal) => {
  const actual = await importOriginal<
    typeof import("@/monitors/memory-systems")
  >();
  return {
    ...actual,
    getGlobalMemoryAccess: state.getGlobal,
    setGlobalMemoryAccess: state.setGlobal,
  };
});

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

import { GatewayContext } from "@/gateway/store";
import { memorySystemMatchesProject } from "@/lib/memory-scope";
import { MemoryAccessPanel } from "@/pages/Memories";

const legacyAccess = {
  audience: "internal" as const,
  owners: ["writer"],
  agents: {
    "*": { r: true, w: false, s: false },
    legacy_writer: { r: true, w: true, s: true },
  },
};

beforeEach(() => {
  vi.clearAllMocks();
  state.getGlobal.mockResolvedValue({ enabled: false, linkPolicy: "use" });
  state.setGlobal.mockImplementation(
    async (_gateway, _slug, access: { enabled: boolean; linkPolicy: string }) =>
      access,
  );
});

describe("MemoryAccessPanel", () => {
  it("keeps a Global Memory visible outside its project links", () => {
    expect(
      memorySystemMatchesProject(
        {
          slug: "global-handbook",
          global_access: { enabled: true, linkPolicy: "use" },
        } as never,
        { "global-handbook": ["project-b"] },
        null,
        "project-a",
      ),
    ).toBe(true);
  });

  it("edits first-class Global Memory and leaves legacy ACL rows read-only", async () => {
    render(
      <GatewayContext.Provider value={state.gateway as never}>
        <MemoryAccessPanel
          slug="shared-research"
          initial={legacyAccess}
          audience="internal"
        />
      </GatewayContext.Provider>,
    );

    const globalSwitch = await screen.findByRole("switch", {
      name: "Available to all agents",
    });
    expect(screen.getByText("Legacy direct access")).toBeInTheDocument();
    expect(screen.getByText("Legacy search")).toBeInTheDocument();
    expect(screen.queryByLabelText(/Add agent/i)).not.toBeInTheDocument();
    expect(screen.getAllByRole("switch")).toHaveLength(1);

    fireEvent.click(globalSwitch);
    expect(
      screen.getByRole("radio", { name: /Read and search only/ }),
    ).toBeChecked();
    fireEvent.click(
      screen.getByRole("radio", { name: /Read, search and update/ }),
    );

    const save = screen.getByRole("button", { name: "Save Global Memory" });
    expect(save).toBeDisabled();
    expect(
      screen.getByText("Global write access affects every agent"),
    ).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("checkbox", {
        name: /I understand that every agent can update/i,
      }),
    );
    fireEvent.click(save);

    await waitFor(() =>
      expect(state.setGlobal).toHaveBeenCalledWith(
        state.gateway,
        "shared-research",
        { enabled: true, linkPolicy: "manage" },
        true,
      ),
    );
  });

  it("shows primary Memory as following its owner without loading Global access", () => {
    render(
      <GatewayContext.Provider value={state.gateway as never}>
        <MemoryAccessPanel
          slug="main-memory"
          initial={legacyAccess}
          audience="internal"
          spaceKind="agent"
          ownerAgentId="main"
        />
      </GatewayContext.Provider>,
    );

    expect(screen.getByText("Primary Memory")).toBeInTheDocument();
    expect(screen.getByText("Follows its agent")).toBeInTheDocument();
    expect(screen.getByText(/belongs to/)).toHaveTextContent(
      "This Memory Space belongs to main. It stays private to that agent and follows it between projects.",
    );
    expect(screen.queryByText("Global Memory")).not.toBeInTheDocument();
    expect(state.getGlobal).not.toHaveBeenCalled();
  });
});
