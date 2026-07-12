/** @vitest-environment jsdom */

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { GatewayContext } from "@/gateway/store";
import ProjectsPanel from "@/pages/backups/ProjectsPanel";

const request = vi.fn();
const gateway = {
  status: "connected",
  request,
  onStatus: vi.fn(() => () => undefined),
};

beforeEach(() => {
  request.mockReset().mockImplementation(async (method: string) => {
    if (method === "backup.export.list") return { ok: true, payload: { exports: [] } };
    if (method === "backup.export.start") return { ok: true, payload: { exportId: "export-a" } };
    throw new Error(`Unexpected method: ${method}`);
  });
});

describe("Projects backup panel", () => {
  it("starts a Projects-only logical easy.db export with safe flags", async () => {
    render(
      <GatewayContext.Provider value={gateway as never}>
        <ProjectsPanel />
      </GatewayContext.Provider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Create Projects export" }));
    await waitFor(() => expect(request).toHaveBeenCalledWith("backup.export.start", {
      selection: { projects: "all" },
      flags: {
        includeDependencies: false,
        includeWorkspaceFiles: false,
        includeSecrets: false,
      },
    }));
  });
});
