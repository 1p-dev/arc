import { beforeEach, describe, expect, it, vi } from "vitest";
import type { GatewaySessionRow } from "../session-utils.types.js";

const mockRows: GatewaySessionRow[] = [
  { key: "agent:ada:aa:1", kind: "direct", updatedAt: 2000, title: "Footer fix" },
  { key: "agent:mai:aa:2", kind: "direct", updatedAt: 1000, title: "Broadband renewal" },
];

const listSessionsPageCooperatively = vi.fn(async () => ({
  ts: 2000,
  path: "(multiple)",
  total: 2,
  count: 2,
  defaults: { modelProvider: null, model: null, contextTokens: null },
  sessions: mockRows.map((row) => ({ ...row })),
}));

const getSessionProjectIds = vi.fn(
  () =>
    new Map<string, string>([
      ["agent:ada:aa:1", "proj-p1"],
      ["agent:mai:aa:2", "proj-home"],
    ]),
);

const listProjects = vi.fn(() => [
  { id: "proj-p1", name: "Player One" },
  { id: "proj-home", name: "Home" },
]);

vi.mock("../../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/config.js")>()),
  loadConfig: () => ({}),
}));

vi.mock("../session-utils.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../session-utils.js")>()),
  listSessionsPageCooperatively,
}));

vi.mock("../../projects/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../projects/store.js")>()),
  getSessionProjectIds,
  listProjects,
}));

import { sessionsHandlers } from "./sessions.js";

describe("sessions.list batched project lookup (T-1215 step 6a)", () => {
  beforeEach(() => {
    listSessionsPageCooperatively.mockClear();
    getSessionProjectIds.mockClear();
    listProjects.mockClear();
  });

  it("attaches projectId and projectName in one batched call rather than one call per row", async () => {
    const respond = vi.fn();
    await sessionsHandlers["sessions.list"]({
      params: { limit: 200 },
      respond,
    } as never);

    expect(getSessionProjectIds).toHaveBeenCalledTimes(1);
    expect(getSessionProjectIds).toHaveBeenCalledWith(["agent:ada:aa:1", "agent:mai:aa:2"]);
    expect(listProjects).toHaveBeenCalledTimes(1);
    expect(respond).toHaveBeenCalledWith(
      true,
      expect.objectContaining({
        sessions: [
          expect.objectContaining({ key: "agent:ada:aa:1", projectId: "proj-p1", projectName: "Player One" }),
          expect.objectContaining({ key: "agent:mai:aa:2", projectId: "proj-home", projectName: "Home" }),
        ],
      }),
      undefined,
    );
  });
});
