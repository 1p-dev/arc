// `agents.update` while another writer edits the config, on a booted gateway.
//
// The update is a `mutateConfigFile` mutation of the fresh config under the
// config lock. It used to read a write baseline and derive its candidate from
// `loadConfig()`, the runtime snapshot, and the order of those two reads decided
// whether an edit landing between them was refused or silently overwritten
// (#664, which put the baseline first). Under the lock there is no such window
// for a cooperating writer, so what is left to pin is what happens to an edit
// made from OUTSIDE the lock -- a hand edit, an older tool -- at either moment:
//
//  - before the update's locked read: the update sees it and keeps it;
//  - between the locked read and the write, to another agent: the update loses
//    the compare-and-swap, re-reads, and both changes land;
//  - between the locked read and the write, to the same agent: a genuine
//    conflict, refused by name, and the other writer's value stands.
//
// The window is real on a tenant: the channel-provider reconciler, the
// secrets-runtime refresh and any other RPC write all write this file while an
// operator is changing an agent in the UI.
//
// The probe is the agent's model: a rename goes on the agent's contact card,
// not this file (36c23b5cd3), and the model is a field the update still
// writes here.
import fsSync from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** Fires once, immediately after the handler's own `loadConfig()`: before its locked read. */
const loadHook = vi.hoisted(() => ({
  afterLoadOnce: undefined as (() => void) | undefined,
  loads: 0,
}));

// Wrapped rather than replaced: the real config I/O runs against a real file.
vi.mock("../../config/config.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../config/config.js")>();
  return {
    ...actual,
    loadConfig: (...args: Parameters<typeof actual.loadConfig>) => {
      const result = actual.loadConfig(...args);
      loadHook.loads += 1;
      const once = loadHook.afterLoadOnce;
      loadHook.afterLoadOnce = undefined;
      once?.();
      return result;
    },
  };
});

// Not what this file is about, and the real one writes bootstrap templates into
// the workspace whenever an update carries one.
vi.mock("../../agents/workspace.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/workspace.js")>()),
  ensureAgentWorkspace: vi.fn(async () => {}),
}));

import { agentFilePath } from "../../config/agent-files.js";
import * as io from "../../config/io.js";
import { setRuntimeConfigSnapshotRefreshHandler } from "../../config/io.js";
import { respondRefusals, withBootedGateway } from "../../test-utils/booted-gateway-config.js";
import { agentsHandlers } from "./agents.js";

const CONCURRENT_MODEL = "openai/set-by-someone-else";
const UPDATE_MODEL = "anthropic/set-by-the-update";

function callUpdate(params: Record<string, unknown>) {
  const respond = vi.fn();
  const handler = agentsHandlers["agents.update"];
  if (!handler) {
    throw new Error("agents.update handler is unavailable");
  }
  const promise = Promise.resolve(
    handler({
      req: { type: "req", id: crypto.randomUUID(), method: "agents.update" },
      params,
      client: null,
      isWebchatConnect: () => false,
      respond,
      context: {} as never,
    }),
  );
  return { promise, respond };
}

function readAgentModel(agentId: string): unknown {
  const parsed = JSON.parse(fsSync.readFileSync(agentFilePath(agentId), "utf-8")) as {
    agent?: { model?: unknown };
  };
  return parsed.agent?.model;
}

/** The edit a writer outside the lock makes to one agent's file. */
function editOnDisk(agentId: string): void {
  const file = agentFilePath(agentId);
  const parsed = JSON.parse(fsSync.readFileSync(file, "utf-8")) as {
    agent: Record<string, unknown>;
  };
  parsed.agent.model = CONCURRENT_MODEL;
  fsSync.writeFileSync(file, `${JSON.stringify(parsed, null, 2)}\n`, "utf-8");
}

/** Run `edit` once, immediately after the next write baseline is read: inside the lock, before the write. */
function editAfterNextBaselineRead(edit: () => void): { fired: () => boolean } {
  const realRead = io.readConfigFileSnapshotForWrite;
  let fired = false;
  vi.spyOn(io, "readConfigFileSnapshotForWrite").mockImplementation(async (...args) => {
    const result = await realRead(...args);
    if (!fired) {
      fired = true;
      edit();
    }
    return result;
  });
  return { fired: () => fired };
}

beforeEach(() => {
  loadHook.afterLoadOnce = undefined;
  loadHook.loads = 0;
  setRuntimeConfigSnapshotRefreshHandler(null);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("agents.update while another writer edits the config", () => {
  it("keeps an edit that lands before its locked read, and makes its own", async () => {
    await withBootedGateway(async () => {
      loadHook.afterLoadOnce = () => editOnDisk("helper");

      const { promise, respond } = callUpdate({ agentId: "main", model: UPDATE_MODEL });
      await expect(promise).resolves.toBeUndefined();

      // The control: the edit has to have landed inside the handler.
      expect(loadHook.loads).toBeGreaterThanOrEqual(1);
      expect(loadHook.afterLoadOnce).toBeUndefined();
      // Asserted FIRST, because it is the defect the old shape had: a write
      // derived from a roster that predates the edit puts helper's old model back.
      expect(readAgentModel("helper")).toBe(CONCURRENT_MODEL);
      expect(readAgentModel("main")).toBe(UPDATE_MODEL);
      expect(respondRefusals(respond)).toEqual([]);
    });
  });

  it("re-reads and keeps an edit to another agent that lands between its read and its write", async () => {
    await withBootedGateway(async () => {
      const hook = editAfterNextBaselineRead(() => editOnDisk("helper"));

      const { promise, respond } = callUpdate({ agentId: "main", model: UPDATE_MODEL });
      await expect(promise).resolves.toBeUndefined();

      expect(hook.fired()).toBe(true);
      expect(readAgentModel("helper")).toBe(CONCURRENT_MODEL);
      expect(readAgentModel("main")).toBe(UPDATE_MODEL);
      expect(respondRefusals(respond)).toEqual([]);
      expect(respond).toHaveBeenCalledWith(true, expect.objectContaining({ ok: true, agentId: "main" }), undefined);
    });
  });

  it("refuses by name when the edit in that window changed the same agent", async () => {
    await withBootedGateway(async () => {
      const hook = editAfterNextBaselineRead(() => editOnDisk("main"));

      const { promise, respond } = callUpdate({ agentId: "main", model: UPDATE_MODEL });
      await expect(promise).resolves.toBeUndefined();

      expect(hook.fired()).toBe(true);
      // A re-run would have put the update's model over theirs and said ok.
      expect(readAgentModel("main")).toBe(CONCURRENT_MODEL);
      expect(respond).toHaveBeenCalledWith(
        false,
        undefined,
        expect.objectContaining({
          code: "UNAVAILABLE",
          message: expect.stringMatching(/another process was writing the config/iu),
        }),
      );
    });
  });

  it("writes normally when nothing lands in the window", async () => {
    // The positive control for the refusal above, on the same fixture: without
    // a concurrent edit the identical call succeeds, so the refusal cannot be
    // an inert fixture refusing everything.
    await withBootedGateway(async () => {
      const helperBefore = fsSync.readFileSync(agentFilePath("helper"), "utf-8");

      const { promise, respond } = callUpdate({ agentId: "main", model: UPDATE_MODEL });
      await promise;

      expect(respondRefusals(respond)).toEqual([]);
      expect(respond).toHaveBeenCalledWith(true, expect.objectContaining({ ok: true, agentId: "main" }), undefined);
      expect(readAgentModel("main")).toBe(UPDATE_MODEL);
      expect(fsSync.readFileSync(agentFilePath("helper"), "utf-8")).toBe(helperBefore);
    });
  });
});
