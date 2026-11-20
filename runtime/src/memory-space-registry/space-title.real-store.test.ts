/**
 * Renaming a memory space here (Frank, 2026-11-20): the title shown is the
 * provider's own unless a local title overrides it, set and cleared one way
 * for every kind. The instance's own spaces keep the rename they always had,
 * their README's first heading; a connected or repository space shows a local
 * title over its provider's, which no listing or reconnect writes over and
 * which clearing gives back. The description stays the provider's. Over the
 * real stores.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { registerMemorySystem, setMemorySystemTitle } from "../knowledge/memory-systems.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../player-one-db/orchestration-store.js";
import { setSystemAgentIds } from "../projects/store.js";
import { memorySpaceCard } from "./card.js";
import { getMemorySpace, listMemorySpaces } from "./registry.js";
import { admitRestoredMemorySpaceRow } from "./restore.js";
import { setMemorySpaceTitle, type SpaceTitleDeps } from "./space-title.js";
import { saveConnectedMemorySpace, setStoredMemorySpaceDescription, setStoredMemorySpaceLocalTitle } from "./store.js";

const PROJECT = "5f0c2a9e-3b1d-4c7a-9e2f-8a6b4d1c0e7f";
let scratch = "";

beforeEach(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "memory-space-title-"));
  setPlayerOneDbPathForTests(path.join(scratch, "1p.db"));
  setOrchestrationDbPathForTests(path.join(scratch, "orchestration.db"));
  setSystemAgentIds([]);
});

afterEach(() => {
  setSystemAgentIds([]);
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  fs.rmSync(scratch, { recursive: true, force: true });
});

/** The production deps, with no Fold sources to read refs against. */
const deps: SpaceTitleDeps = {
  spaces: listMemorySpaces,
  sources: () => [],
  setInstanceTitle: setMemorySystemTitle,
  setLocalTitle: setStoredMemorySpaceLocalTitle,
};

function account(id: string, provider: "fold-cloud" | "fold-community", url: string): void {
  getPlayerOneDb()
    .prepare(
      `INSERT OR IGNORE INTO memory_accounts (id, provider, name, url, place, confirmed_at, created_at, updated_at)
       VALUES (?, ?, 'Account', ?, 'automatic', 1, 1, 1)`,
    )
    .run(id, provider, url);
}

function foldSpace(): string {
  account("fold-cloud:1", "fold-cloud", "https://query.fold.example");
  const id = saveConnectedMemorySpace({
    provider: "fold-cloud",
    spaceId: "team-notes",
    title: "Team notes",
    account: "fold-cloud:1",
    indexSource: "manual-fold:team-notes",
  }).id;
  setStoredMemorySpaceDescription(id, { title: "Team notes", description: "What the team learned.", from: "provider" });
  return id;
}

function repositorySpace(): string {
  account("fold-community:1", "fold-community", "https://fold.example.com");
  return saveConnectedMemorySpace({
    provider: "fold-community",
    spaceId: PROJECT,
    title: "Arc",
    account: "fold-community:1",
    indexSource: "manual-fold:arc",
    repository: { owner: "example-org", repo: "arc", branch: "main" },
  }).id;
}

/** One of the instance's own spaces, made on disk and registered as any is. */
function instanceSpace(slug: string, heading: string): { id: string; root: string } {
  const root = path.join(scratch, "ws", "memories", slug);
  fs.mkdirSync(path.join(root, "system"), { recursive: true });
  fs.writeFileSync(path.join(root, "README.md"), `# ${heading}\n\nWhat the team keeps.\n`);
  fs.writeFileSync(path.join(root, "READ.md"), "# Read\n");
  fs.writeFileSync(path.join(root, "WRITE.md"), "# Write\n");
  fs.writeFileSync(
    path.join(root, "system", "access.json"),
    JSON.stringify({ audience: "internal", owners: [], agents: { "*": { r: true, w: true, s: true } } }),
  );
  const row = registerMemorySystem({ slug, workspace_path: path.join(scratch, "ws"), system_root: root });
  return { id: row.memory_id, root };
}

function refusalOf(run: () => unknown): { code?: string; message?: string } {
  try {
    run();
  } catch (error) {
    return error as { code?: string; message?: string };
  }
  throw new Error("expected a refusal");
}

describe("a connected space's local title", () => {
  it("is shown over its provider's, with the provider's kept, and clearing shows the provider's again", () => {
    const id = foldSpace();
    const set = setMemorySpaceTitle({ space: id, title: "Launch lessons", actor: "ui" }, deps);
    expect(set.card).toMatchObject({ title: "Launch lessons", titleFrom: "local", providerTitle: "Team notes" });
    expect(set.cleared).toBe(false);

    const cleared = setMemorySpaceTitle({ space: id, title: null, actor: "ui" }, deps);
    expect(cleared.cleared).toBe(true);
    expect(cleared.card.title).toBe("Team notes");
    expect(cleared.card.titleFrom).toBeUndefined();
    expect(cleared.card.providerTitle).toBeUndefined();
  });

  it("is cleared by an empty title as by null", () => {
    const id = foldSpace();
    setMemorySpaceTitle({ space: id, title: "Launch lessons", actor: "ui" }, deps);
    expect(setMemorySpaceTitle({ space: id, title: "   ", actor: "ui" }, deps).card.title).toBe("Team notes");
  });

  it("stays shown through a listing and a reconnect, which update only the provider's, and clearing gives the latest", () => {
    const id = foldSpace();
    setMemorySpaceTitle({ space: id, title: "Launch lessons", actor: "ui" }, deps);
    setStoredMemorySpaceDescription(id, {
      title: "Team notes 2026",
      description: "Renamed at Fold.",
      from: "provider",
    });
    saveConnectedMemorySpace({
      provider: "fold-cloud",
      spaceId: "team-notes",
      title: "Team notes 2027",
      account: "fold-cloud:1",
      indexSource: "manual-fold:team-notes",
    });
    expect(memorySpaceCard(getMemorySpace(id)!)).toMatchObject({
      title: "Launch lessons",
      providerTitle: "Team notes 2027",
    });

    expect(setMemorySpaceTitle({ space: id, title: null, actor: "ui" }, deps).card.title).toBe("Team notes 2027");
  });

  it("leaves the description the provider's", () => {
    const id = foldSpace();
    const set = setMemorySpaceTitle({ space: id, title: "Launch lessons", actor: "ui" }, deps);
    expect(set.card).toMatchObject({ description: "What the team learned.", descriptionFrom: "provider" });
  });

  it("is set again with the same result, and by the space's ref as by its id", () => {
    const id = foldSpace();
    const ref = memorySpaceCard(getMemorySpace(id)!).ref!;
    setMemorySpaceTitle({ space: ref, title: "Launch lessons", actor: "ui" }, deps);
    const again = setMemorySpaceTitle({ space: ref, title: "Launch lessons", actor: "ui" }, deps);
    expect(again.card).toMatchObject({ id, title: "Launch lessons", providerTitle: "Team notes" });
  });

  it("loses characters that hide or reorder text, and is clipped", () => {
    const id = foldSpace();
    const set = setMemorySpaceTitle(
      { space: id, title: `Launch\u202e lessons\u200b ${"x".repeat(200)}`, actor: "ui" },
      deps,
    );
    expect(set.card.title.startsWith("Launch lessons x")).toBe(true);
    expect(set.card.title.length).toBeLessThanOrEqual(120);
  });
});

describe("a local title through a full restore", () => {
  it("is kept with the provider's own, and nothing else the archive says about the title", () => {
    const admitted = admitRestoredMemorySpaceRow(getPlayerOneDb(), {
      id: "11111111-1111-4111-8111-111111111111",
      kind: "connected",
      provider: "fold-cloud",
      space_id: "team-notes",
      title: "Launch lessons",
      title_from: "local",
      provider_title: "Team notes",
    });
    expect(admitted).toMatchObject({ title: "Launch lessons", title_from: "local", provider_title: "Team notes" });
    const unread = admitRestoredMemorySpaceRow(getPlayerOneDb(), {
      id: "22222222-2222-4222-8222-222222222222",
      kind: "connected",
      provider: "fold-cloud",
      space_id: "other-notes",
      title: "Other",
      title_from: "something else",
    });
    expect(unread).toMatchObject({ title_from: null, provider_title: null });
  });
});

describe("a repository space's local title", () => {
  it("is set, shown and cleared the same way, the repository unchanged", () => {
    const id = repositorySpace();
    const set = setMemorySpaceTitle({ space: id, title: "Arc's notes", actor: "ui" }, deps);
    expect(set.card).toMatchObject({
      kind: "repository",
      title: "Arc's notes",
      titleFrom: "local",
      providerTitle: "Arc",
      repository: { owner: "example-org", repo: "arc", branch: "main" },
    });
    expect(setMemorySpaceTitle({ space: id, title: "", actor: "ui" }, deps).card.title).toBe("Arc");
  });
});

describe("one of the instance's own spaces", () => {
  it("is renamed through its README's first heading, the rename it always had, and named by slug too", () => {
    const own = instanceSpace("team-notes", "Team notes");
    const set = setMemorySpaceTitle({ space: "team-notes", title: "Launch lessons", actor: "ui" }, deps);
    expect(set.card).toMatchObject({ id: own.id, kind: "instance", title: "Launch lessons" });
    expect(fs.readFileSync(path.join(own.root, "README.md"), "utf8")).toMatch(/^# Launch lessons\n/);
    expect(fs.readFileSync(path.join(own.root, "system", "changelog.md"), "utf8")).toContain(
      '[ui] title set to "Launch lessons"',
    );
    expect(setMemorySpaceTitle({ space: own.id, title: "Launch lessons", actor: "ui" }, deps).card.title).toBe(
      "Launch lessons",
    );
  });

  it("is cleared to its slug, the name it shows with no title", () => {
    const own = instanceSpace("team-notes", "Team notes");
    const cleared = setMemorySpaceTitle({ space: own.id, title: null, actor: "ui" }, deps);
    expect(cleared).toMatchObject({ cleared: true, card: { title: "team-notes" } });
    expect(fs.readFileSync(path.join(own.root, "README.md"), "utf8")).toMatch(/^# team-notes\n/);
  });
});

describe("a rename that cannot be made", () => {
  it("names nothing here: refused with the step that lists the spaces, nothing written", () => {
    const id = foldSpace();
    const refused = refusalOf(() => setMemorySpaceTitle({ space: "no-such-space", title: "X", actor: "ui" }, deps));
    expect(refused.code).toBe("memory_space_not_found");
    expect(refused.message).toContain("memory_accounts action=list");
    expect(memorySpaceCard(getMemorySpace(id)!).title).toBe("Team notes");
  });

  it("gives a title that is not text: refused with what to send", () => {
    const id = foldSpace();
    const refused = refusalOf(() => setMemorySpaceTitle({ space: id, title: 42, actor: "ui" }, deps));
    expect(refused).toMatchObject({ code: "invalid_argument" });
    expect(refused.message).toContain('"" or null');
  });

  it("names a memory waiting to be connected again: refused with its step", () => {
    // Its account is gone, so it is kept with its places and used by nothing.
    const id = saveConnectedMemorySpace({
      provider: "fold-cloud",
      spaceId: "old-notes",
      title: "Old notes",
      account: "fold-cloud:gone",
      indexSource: "manual-fold:old-notes",
    }).id;
    const refused = refusalOf(() => setMemorySpaceTitle({ space: id, title: "X", actor: "ui" }, deps));
    expect(refused.code).toBe("memory_connect_again");
    expect(refused.message).toContain("add the account again");
  });
});
