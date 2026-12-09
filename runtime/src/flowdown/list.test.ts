import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The flow listing runs every 30 s (the cron scan) and twice per inbound
// channel message, and it used to list every `flows/` folder and read and
// parse every FLOW.md each time: 285 ms of CPU a pass at mai's shape (whole-scan
// audit row 5). It now keeps a folder's listing while its mtime holds and a
// FLOW.md's parse while its inode, size and mtime hold. An edit, a new flow and
// a delete must still show on the very next call.

const state = vi.hoisted(() => ({
  workspaces: [] as Array<{ id: string; name: string; localPath: string }>,
}));

vi.mock("../workspaces/manager.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  workspaceList: async () => state.workspaces,
}));

const { flowListingCounters, listFlows, resetFlowListingCacheForTests } = await import("./list.js");
const { setFlowTriggerState } = await import("./store/trigger-registry.js");
const { setOrchestrationDbPathForTests } = await import("../player-one-db/orchestration-store.js");

const OLD = 1_700_000_000_000;
let root = "";

function flowText(name: string, description: string, trigger = "Started by the operator."): string {
  return [
    `# Flow: ${name}`,
    "",
    `> ${description}`,
    "",
    "## Trigger",
    "",
    trigger,
    "",
    "## Steps",
    "",
    "### Do the thing",
    "",
    "Do it.",
    "",
  ].join("\n");
}

function writeFlow(workspace: string, folder: string, text: string, mtimeMs = OLD): string {
  const file = path.join(root, workspace, "flows", folder, "FLOW.md");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  fs.utimesSync(file, new Date(mtimeMs), new Date(mtimeMs));
  return file;
}

/** Date every folder in the past, so no kept listing is inside the racy window. */
function ageFolders(dir = root): void {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      ageFolders(path.join(dir, entry.name));
    }
  }
  fs.utimesSync(dir, new Date(OLD), new Date(OLD));
}

function work(before: { folderReads: number; fileParses: number; triggerBuilds: number }) {
  return {
    folderReads: flowListingCounters.folderReads - before.folderReads,
    fileParses: flowListingCounters.fileParses - before.fileParses,
    triggerBuilds: flowListingCounters.triggerBuilds - before.triggerBuilds,
  };
}

function view(flows: Awaited<ReturnType<typeof listFlows>>) {
  return flows.map((flow) => ({
    name: flow.name,
    description: flow.description,
    path: flow.path,
    workspaceId: flow.workspaceId,
    modifiedAt: flow.modifiedAt,
    stepCount: flow.stepCount,
    triggers: flow.triggers,
    parseError: flow.parseError,
  }));
}

/** What a listing that kept nothing returns. */
async function freshListing() {
  resetFlowListingCacheForTests();
  return view(await listFlows());
}

beforeEach(() => {
  resetFlowListingCacheForTests();
  root = fs.mkdtempSync(path.join(os.tmpdir(), "flow-list-"));
  state.workspaces = [];
  for (let w = 0; w < 6; w++) {
    const id = `ws-${w}`;
    fs.mkdirSync(path.join(root, id), { recursive: true });
    state.workspaces.push({ id, name: `Workspace ${w}`, localPath: path.join(root, id) });
    // Two of the six hold flows, as most of mai's workspaces hold none.
    if (w < 2) {
      for (let f = 0; f < 4; f++) {
        writeFlow(id, `flow-${f}`, flowText(`flow-${w}-${f}`, `Flow ${f} of ${id}`), OLD + w * 10 + f);
      }
    }
  }
  ageFolders();
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe("listFlows keeps what the disk says is unchanged", () => {
  it("reads no folder and parses no file again when nothing changed", async () => {
    const first = await listFlows();
    expect(first).toHaveLength(8);

    const before = { ...flowListingCounters };
    const again = await listFlows();

    expect(work(before)).toEqual({ folderReads: 0, fileParses: 0, triggerBuilds: 0 });
    expect(view(again)).toEqual(view(first));
  });

  it("sees an in-place edit on the next call and parses only that file", async () => {
    await listFlows();
    writeFlow("ws-1", "flow-2", flowText("flow-1-2", "Rewritten in place"), OLD + 500);

    const before = { ...flowListingCounters };
    const flows = await listFlows();

    expect(work(before)).toEqual({ folderReads: 0, fileParses: 1, triggerBuilds: 1 });
    expect(flows.find((flow) => flow.name === "flow-1-2")?.description).toBe("Rewritten in place");
    expect(view(flows)).toEqual(await freshListing());
  });

  it("sees an edit that keeps the size and the mtime, by its ctime", async () => {
    await listFlows();
    const original = flowText("flow-0-1", "Flow 1 of ws-0");
    const same = original.replace("Flow 1 of ws-0", "Flow X of ws-0");
    expect(same.length).toBe(original.length);
    writeFlow("ws-0", "flow-1", same, OLD + 1);

    const flows = await listFlows();
    expect(flows.find((flow) => flow.name === "flow-0-1")?.description).toBe("Flow X of ws-0");
  });

  it("sees a new flow in a workspace that had none, and in one that had some", async () => {
    await listFlows();
    writeFlow("ws-4", "first", flowText("brand-new", "The first flow here"));
    writeFlow("ws-0", "flow-9", flowText("flow-0-9", "Added beside the others"));

    const before = { ...flowListingCounters };
    const flows = await listFlows();

    expect(flows.map((flow) => flow.name)).toEqual(expect.arrayContaining(["brand-new", "flow-0-9"]));
    expect(work(before).fileParses).toBe(2);
    expect(view(flows)).toEqual(await freshListing());
  });

  it("drops a deleted flow and a deleted flows folder", async () => {
    await listFlows();
    fs.rmSync(path.join(root, "ws-0", "flows", "flow-3"), { recursive: true });
    fs.rmSync(path.join(root, "ws-1", "flows"), { recursive: true });

    const flows = await listFlows();
    expect(flows.map((flow) => flow.name).toSorted()).toEqual(["flow-0-0", "flow-0-1", "flow-0-2"]);
    expect(view(flows)).toEqual(await freshListing());
  });

  it("reports a flow that stops parsing, and recovers when it is fixed", async () => {
    await listFlows();
    const file = path.join(root, "ws-0", "flows", "flow-0", "FLOW.md");
    writeFlow("ws-0", "flow-0", flowText("flow-0-0", "Broken", "```json\n[{]\n```"), OLD + 900);
    expect(view(await listFlows())).toEqual(await freshListing());

    writeFlow("ws-0", "flow-0", flowText("flow-0-0", "Fixed"), OLD + 901);
    expect((await listFlows()).find((flow) => flow.path === file)?.description).toBe("Fixed");
  });

  it("gives each call its own trigger declarations, so a caller's edit does not reach the kept parse", async () => {
    writeFlow(
      "ws-2",
      "watched",
      flowText("watched", "Has a declared trigger", '```json\n[{ "type": "event", "event": "channel.message" }]\n```'),
    );
    const first = await listFlows({ workspaceId: "ws-2", includeUnregisteredTriggers: true });
    const declaration = first[0]?.triggers[0]?.declaration;
    expect(declaration).toBeDefined();
    if (declaration) {
      declaration.event = "edited by a caller";
    }

    const again = await listFlows({ workspaceId: "ws-2", includeUnregisteredTriggers: true });
    expect(again[0]?.triggers[0]?.declaration).not.toHaveProperty("event", "edited by a caller");
  });

  it("rebuilds trigger rows once the flow tables are written, and not before", async () => {
    writeFlow(
      "ws-2",
      "watched",
      flowText("watched", "Has a declared trigger", '```json\n[{ "type": "event", "event": "channel.message" }]\n```'),
    );
    const options = { workspaceId: "ws-2", includeUnregisteredTriggers: true };
    await listFlows(options);
    // Building may itself adopt or stage a row; the call after that is the steady state.
    const settled = await listFlows(options);
    const row = settled[0]?.triggers[0];
    expect(row).toBeDefined();
    // "active" would be staged back to disabled for a flow with no accepted build.
    const target = row?.state === "draft" ? "disabled" : "draft";

    const before = { ...flowListingCounters };
    await listFlows(options);
    expect(work(before).triggerBuilds).toBe(0);

    if (row) {
      setFlowTriggerState({ subscription: row, state: target });
    }
    const after = await listFlows(options);
    expect(after[0]?.triggers[0]?.state).toBe(target);
    expect(work(before).triggerBuilds).toBe(1);
  });

  it("reads a FLOW.md read within two seconds of its mtime again, until it is older than that", async () => {
    // A change in the same mtime tick as the read could otherwise go unseen (git's racy rule).
    writeFlow("ws-3", "fresh", flowText("fresh", "Just written"), Date.now());
    await listFlows();
    const before = { ...flowListingCounters };
    await listFlows();
    expect(work(before).fileParses).toBe(1);

    const later = Date.now() + 5_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(later);
    try {
      const settling = { ...flowListingCounters };
      await listFlows();
      await listFlows();
      // Read once more now that it is old enough to trust, and then kept.
      expect(work(settling).fileParses).toBe(1);
    } finally {
      clock.mockRestore();
    }
  });

  it("builds trigger rows afresh on a reopened database, even where its counters match the last one", async () => {
    // A new connection starts its write counter and data_version afresh; rows
    // kept from the last connection must not pass for this one's.
    writeFlow(
      "ws-2",
      "watched",
      flowText("watched", "Has a declared trigger", '```json\n[{ "type": "event", "event": "channel.message" }]\n```'),
    );
    const options = { workspaceId: "ws-2", includeUnregisteredTriggers: true };
    try {
      setOrchestrationDbPathForTests(path.join(root, "first.db"));
      const row = (await listFlows(options))[0]?.triggers[0];
      expect(row).toBeDefined();
      if (!row) {
        return;
      }

      // Each store is written before any listing watches it, so both stamp their first state alike.
      setOrchestrationDbPathForTests(path.join(root, "a.db"));
      resetFlowListingCacheForTests();
      setFlowTriggerState({ subscription: row, state: "disabled" });
      expect((await listFlows(options))[0]?.triggers[0]?.state).toBe("disabled");

      setOrchestrationDbPathForTests(path.join(root, "b.db"));
      setFlowTriggerState({ subscription: row, state: "draft" });
      expect((await listFlows(options))[0]?.triggers[0]?.state).toBe("draft");
    } finally {
      setOrchestrationDbPathForTests(null);
    }
  });

  it("starts afresh for a workspace that moved", async () => {
    await listFlows();
    const moved = path.join(root, "elsewhere");
    fs.mkdirSync(moved);
    state.workspaces[0] = { ...state.workspaces[0], localPath: moved };
    const file = path.join(moved, "flows", "only", "FLOW.md");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, flowText("only", "In the new place"));

    const flows = await listFlows({ workspaceId: "ws-0" });
    expect(flows.map((flow) => flow.name)).toEqual(["only"]);
  });

  it("skips node_modules inside flow directories without changing the flows found", async () => {
    const baseline = view(await listFlows());
    resetFlowListingCacheForTests();
    const withoutNodeModulesBefore = { ...flowListingCounters };
    await listFlows();
    const withoutNodeModulesReads = work(withoutNodeModulesBefore).folderReads;

    // Seed a deep vendored node_modules tree inside a flow directory.
    const nmRoot = path.join(root, "ws-0", "flows", "flow-0", "node_modules");
    for (let pkg = 0; pkg < 15; pkg += 1) {
      const dir = path.join(nmRoot, `pkg-${pkg}`, "dist", "lib");
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "index.js"), "module.exports = 1;\n");
    }
    ageFolders();

    resetFlowListingCacheForTests();
    const withNodeModulesBefore = { ...flowListingCounters };
    const withNodeModules = view(await listFlows());
    const withNodeModulesReads = work(withNodeModulesBefore).folderReads;

    expect(withNodeModules).toEqual(baseline);
    expect(withNodeModulesReads).toBe(withoutNodeModulesReads);
  });
});
