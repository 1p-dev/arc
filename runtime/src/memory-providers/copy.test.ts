import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Copying a Memory Space to a provider: stored secrets masked in every file,
 * a stopped copy picked up where it stopped (a file already there with the
 * same bytes is not sent again), the files sent and received compared, and
 * the new space connected with the migration's yes. The original is only read.
 */

const state = vi.hoisted(() => ({
  there: new Map<string, string>(),
  written: [] as Array<{ path: string; text: string }>,
  made: 0,
  connected: [] as unknown[],
}));

vi.mock("./fold-community/copy-out.js", () => ({
  foldCommunityCopyOut: {
    read: async () => ({
      files: [
        { path: "memory/inbox/venue.md", text: "The venue key is venue-door-code-48213917." },
        { path: "memory/library/bakers.md", text: "Rose Bakery." },
      ],
      left: [],
    }),
    describe: async () => ({ title: "Launches", purpose: "What the launches team learned." }),
  },
}));

vi.mock("./fold-cloud/copy-in.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("./fold-cloud/copy-in.js")>();
  return {
    foldCloudCopyIn: {
      plan: original.planFoldCopy,
      make: async () => {
        state.made += 1;
        return "launches-x1y2";
      },
      present: async () => new Map(state.there),
      write: async (_account: unknown, _space: string, file: { path: string; text: string }) => {
        state.written.push(file);
        const { createHash } = await import("node:crypto");
        state.there.set(file.path, createHash("sha256").update(file.text, "utf8").digest("hex"));
        return { written: true };
      },
    },
  };
});

vi.mock("../agents/tool-result-mask/secrets.js", () => ({
  maskableSecrets: async () => [{ name: "venue-key", value: "venue-door-code-48213917" }],
}));

vi.mock("./accounts/memories.js", () => ({
  connectMigratedSpace: async (input: unknown) => {
    state.connected.push(input);
    return "manual-fold:launches";
  },
}));

const { runCopy } = await import("./copy.js");
const { createHash } = await import("node:crypto");

const ACCOUNT = {
  id: "fold-cloud:1",
  provider: "fold-cloud" as const,
  name: "Fold",
  url: "https://query.fold.example",
  controlUrl: "https://control.fold.example",
  place: "when-picked" as const,
  confirmed: true,
  createdAt: 0,
  updatedAt: 0,
};

function progress() {
  return {
    id: "copy-1",
    space: "launches",
    account: ACCOUNT.id,
    state: "running" as const,
    sent: 0,
    received: 0,
    total: 0,
    refused: [],
    left: [],
  };
}

beforeEach(() => {
  state.there = new Map();
  state.written = [];
  state.made = 0;
  state.connected = [];
});

describe("copying a memory space to a provider", () => {
  it("masks stored secrets, makes the space, compares the counts and connects it with the migration's yes", async () => {
    const run = progress();
    await runCopy({ space: "launches", account: ACCOUNT, projects: ["p-1"], everyProject: false }, run);
    expect(state.made).toBe(1);
    expect(state.written.map((file) => file.path)).toEqual(["inbox/venue.md", "reference/library/bakers.md"]);
    expect(state.written[0]?.text).toBe("The venue key is [masked].");
    expect(JSON.stringify(state.written)).not.toContain("48213917");
    expect(run).toMatchObject({ state: "done", target: "launches-x1y2", sent: 2, received: 2, total: 2 });
    expect(state.connected).toEqual([
      expect.objectContaining({ space: "launches-x1y2", title: "Launches", projects: ["p-1"], everyProject: false }),
    ]);
  });

  it("picks up where it stopped: a file already there with the same bytes is not sent again", async () => {
    state.there.set("reference/library/bakers.md", createHash("sha256").update("Rose Bakery.", "utf8").digest("hex"));
    const run = progress();
    await runCopy(
      { space: "launches", account: ACCOUNT, target: "launches-x1y2", projects: [], everyProject: true },
      run,
    );
    expect(state.made).toBe(0);
    expect(state.written.map((file) => file.path)).toEqual(["inbox/venue.md"]);
    expect(run).toMatchObject({ sent: 1, received: 2, total: 2 });
  });
});
