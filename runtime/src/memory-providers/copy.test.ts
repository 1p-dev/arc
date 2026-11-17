import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Copying a Memory Space to a provider: stored secrets masked in every file,
 * a stopped copy picked up where it stopped (a file already there with the
 * same bytes is not sent again), the files sent and received compared, and
 * the new space connected with the migration's yes. The original is only read.
 * A copy a restart cut off reads as interrupted, and starting it again fills
 * the same space at the provider.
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
    describe: () => ({ title: "Launches", purpose: "What the launches team learned." }),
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

const { runCopy, startCopy, latestCopyOf, resumeTarget } = await import("./copy.js");
const { saveCopyRecord, readCopyRecord } = await import("./copy-store.js");
const { setPlayerOneDbPathForTests } = await import("../player-one-db/database.js");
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
    startedAt: 1,
  };
}

let scratch = "";

beforeEach(() => {
  state.there = new Map();
  state.written = [];
  state.made = 0;
  state.connected = [];
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "memory-copy-"));
  setPlayerOneDbPathForTests(path.join(scratch, "1p.db"));
});

afterEach(() => {
  setPlayerOneDbPathForTests(null);
  fs.rmSync(scratch, { recursive: true, force: true });
});

/** Waits for a started copy to stop running and for what it kept to say so. */
async function settled(space: string) {
  await vi.waitFor(() => expect(readCopyRecord(space)?.state).not.toBe("running"));
  return latestCopyOf(space);
}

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

  it("keeps the space it fills before a file goes, so a restart leaves it read as interrupted", async () => {
    // What 1p.db holds after a restart cut a copy off: running, with no copy of it live in this process.
    await saveCopyRecord({ ...progress(), space: "notes", target: "notes-a1", sent: 3, total: 9 });
    expect(latestCopyOf("notes")).toMatchObject({ state: "interrupted", target: "notes-a1", sent: 3, total: 9 });
  });

  it("starts an interrupted copy again in the space it was filling, sending only what is not there", async () => {
    const venue = createHash("sha256").update("The venue key is [masked].", "utf8").digest("hex");
    state.there.set("inbox/venue.md", venue);
    await saveCopyRecord({ ...progress(), target: "launches-x1y2", sent: 1, total: 2 });
    // What the page's plan and the tool's card offer, and pass back as the target.
    const target = resumeTarget("launches", ACCOUNT.id);
    expect(target).toBe("launches-x1y2");
    expect(resumeTarget("launches", "fold-cloud:other")).toBeUndefined();
    await startCopy({ space: "launches", account: ACCOUNT, target, projects: [], everyProject: true });
    expect(await settled("launches")).toMatchObject({ state: "done", target: "launches-x1y2", sent: 1, received: 2 });
    expect(state.made).toBe(0);
    expect(state.written.map((file) => file.path)).toEqual(["reference/library/bakers.md"]);
  });

  it("makes a new space when the last copy finished, and keeps that it finished", async () => {
    await saveCopyRecord({ ...progress(), space: "events", state: "done", target: "events-old", received: 2 });
    expect(resumeTarget("events", ACCOUNT.id)).toBeUndefined();
    await startCopy({ space: "events", account: ACCOUNT, projects: [], everyProject: true });
    expect(await settled("events")).toMatchObject({ state: "done", target: "launches-x1y2" });
    expect(state.made).toBe(1);
    expect(readCopyRecord("events")).toMatchObject({ state: "done", target: "launches-x1y2", received: 2 });
  });

  it("copies into a new space when started without a target, even where a copy could be picked up", async () => {
    await saveCopyRecord({ ...progress(), space: "trips", target: "trips-old", sent: 1, total: 2 });
    // The dialog or the card chose a new space: the start decides nothing itself.
    await startCopy({ space: "trips", account: ACCOUNT, projects: [], everyProject: true });
    expect(await settled("trips")).toMatchObject({ state: "done", target: "launches-x1y2" });
    expect(state.made).toBe(1);
  });
});
