import { describe, expect, it, vi } from "vitest";
import type { ImportResolutionV7, SelectionV7 } from "./full-contracts.js";
import type { EntityDiff } from "./import-types.js";
import type { ListedEntity } from "./pack-types.js";
import {
  DEFAULT_PAGE_LIMIT,
  EXPORT_SECTIONS,
  InvalidCursorError,
  MAX_PAGE_LIMIT,
  clampLimit,
  countFromAll,
  countListed,
  decodeCursor,
  encodeCursor,
  expandImportResolution,
  exportSectionOf,
  isExportListKind,
  isExportSection,
  listPageFromAll,
  pageBringsChats,
  pageFromListed,
  pageImportItems,
  readCursor,
  type BringsChatEntry,
} from "./paging.js";

function base64url(text: string): string {
  return Buffer.from(text, "utf8").toString("base64url");
}

function entities(count: number, name: (index: number) => string = (index) => `Item ${index}`): ListedEntity[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `id-${String(index).padStart(5, "0")}`,
    name: name(index),
  }));
}

/** Every page of a full list, in order. */
function walk(items: readonly ListedEntity[], request: { limit?: number; query?: string } = {}): ListedEntity[][] {
  const pages: ListedEntity[][] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = pageFromListed(items, { ...request, cursor });
    pages.push(page.items);
    if (!page.nextCursor) {
      return pages;
    }
    cursor = page.nextCursor;
  }
}

describe("cursors", () => {
  it("round-trips a string position and a numeric one", () => {
    const text = encodeCursor({ key: "alpha", id: "agent-1" });
    expect(decodeCursor(text, { key: "string", id: "string" })).toEqual({ key: "alpha", id: "agent-1" });
    const numeric = encodeCursor({ key: 1_700_000_000_000, id: 42 });
    expect(decodeCursor(numeric, { key: "number", id: "number" })).toEqual({ key: 1_700_000_000_000, id: 42 });
  });

  it("is opaque base64url, safe in a URL without escaping", () => {
    expect(encodeCursor({ key: "Été / ? & =", id: "x+y" })).toMatch(/^[A-Za-z0-9_-]+$/);
  });

  it.each([
    ["characters outside base64url", "not a cursor!"],
    ["an empty string", ""],
    ["a number", 42],
    ["an overlong string", "A".repeat(4096)],
    ["base64url of text that is not JSON", base64url("definitely not json")],
    ["base64url of a JSON array", base64url("[1,2]")],
    ["base64url of JSON null", base64url("null")],
    ["an unknown version", base64url(JSON.stringify({ v: 2, k: "a", i: "b" }))],
    ["a missing key part", base64url(JSON.stringify({ v: 1, i: "b" }))],
    ["a key of the wrong type", base64url(JSON.stringify({ v: 1, k: 5, i: "b" }))],
    ["a non-finite number", base64url('{"v":1,"k":"a","i":1e999}')],
  ])("refuses %s as invalid_cursor", (_label, cursor) => {
    let caught: unknown;
    try {
      decodeCursor(cursor, { key: "string", id: "string" });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(InvalidCursorError);
    expect((caught as InvalidCursorError).code).toBe("invalid_cursor");
  });

  it("refuses a cursor issued by a list with a differently typed key", () => {
    const auditCursor = encodeCursor({ key: 1_700_000_000_000, id: 7 });
    expect(() => decodeCursor(auditCursor, { key: "string", id: "string" })).toThrow(InvalidCursorError);
  });

  it("reads an absent cursor as the first page", () => {
    expect(readCursor(undefined, { key: "string", id: "string" })).toBeNull();
    expect(readCursor(null, { key: "string", id: "string" })).toBeNull();
    expect(readCursor("", { key: "string", id: "string" })).toBeNull();
  });

  it("makes a malformed cursor a clear error from the pager, not an empty page", () => {
    expect(() => pageFromListed(entities(3), { cursor: "garbage!" })).toThrow(InvalidCursorError);
  });
});

describe("clampLimit", () => {
  it.each([
    [undefined, DEFAULT_PAGE_LIMIT],
    [null, DEFAULT_PAGE_LIMIT],
    ["10", DEFAULT_PAGE_LIMIT],
    [Number.NaN, DEFAULT_PAGE_LIMIT],
    [Number.POSITIVE_INFINITY, DEFAULT_PAGE_LIMIT],
    [0, 1],
    [-5, 1],
    [2.7, 2],
    [120, 120],
    [1000, MAX_PAGE_LIMIT],
  ])("clamps %s to %s", (limit, expected) => {
    expect(clampLimit(limit)).toBe(expected);
  });

  it("caps what the pager returns, whatever the request asks for", () => {
    const page = pageFromListed(entities(300), { limit: 1000 });
    expect(page.items).toHaveLength(MAX_PAGE_LIMIT);
    expect(page.total).toBe(300);
    expect(page.nextCursor).not.toBeNull();
  });

  it("defaults to fifty", () => {
    expect(pageFromListed(entities(80)).items).toHaveLength(50);
  });
});

describe("pageFromListed", () => {
  it("sorts by lowercased name, then id, by code unit rather than locale", () => {
    const items: ListedEntity[] = [
      { id: "b", name: "beta" },
      { id: "c", name: "Alpha" },
      { id: "a", name: "alpha" },
      { id: "d", name: "émile" },
      { id: "e", name: "Zeta" },
    ];
    // "é" (U+00E9) sorts after "z" by code unit; a locale collation would put it beside "e".
    expect(pageFromListed(items).items.map((item) => item.id)).toEqual(["a", "c", "b", "e", "d"]);
  });

  it("filters by a case-insensitive query on the name or the id, and reports the matches as total", () => {
    const items: ListedEntity[] = [
      { id: "agent-research", name: "Research Desk" },
      { id: "agent-ops", name: "Operations" },
      { id: "flow-1", name: "Проект Альфа" },
    ];
    expect(pageFromListed(items, { query: "  RESEARCH " }).items.map((item) => item.id)).toEqual(["agent-research"]);
    expect(pageFromListed(items, { query: "AGENT-O" }).items.map((item) => item.id)).toEqual(["agent-ops"]);
    // Case folding is Unicode, not ASCII: the reason paging is not a SQL LIKE.
    expect(pageFromListed(items, { query: "проект" }).items.map((item) => item.id)).toEqual(["flow-1"]);
    const none = pageFromListed(items, { query: "nothing like it" });
    expect(none).toEqual({ items: [], nextCursor: null, total: 0 });
  });

  it("keeps only eligible ids, and counts only them", () => {
    const page = pageFromListed(entities(10), { eligible: new Set(["id-00002", "id-00007", "not-listed"]) });
    expect(page.items.map((item) => item.id)).toEqual(["id-00002", "id-00007"]);
    expect(page.total).toBe(2);
  });

  it("reports the same total on every page: it counts matches, not what follows the cursor", () => {
    const first = pageFromListed(entities(7), { limit: 3 });
    const second = pageFromListed(entities(7), { limit: 3, cursor: first.nextCursor ?? undefined });
    expect([first.total, second.total]).toEqual([7, 7]);
  });

  it("lists a repeated id once", () => {
    const page = pageFromListed([
      { id: "x", name: "One" },
      { id: "x", name: "One again" },
      { id: "y", name: "Two" },
    ]);
    expect(page.items.map((item) => item.id)).toEqual(["x", "y"]);
    expect(page.total).toBe(2);
  });

  it("ends with a null cursor exactly when nothing follows", () => {
    expect(pageFromListed(entities(3), { limit: 3 }).nextCursor).toBeNull();
    expect(pageFromListed(entities(4), { limit: 3 }).nextCursor).not.toBeNull();
  });

  it("stays stable when items are added while someone pages: nothing repeats, nothing is skipped", () => {
    const before: ListedEntity[] = [
      { id: "1", name: "bravo" },
      { id: "2", name: "delta" },
      { id: "3", name: "foxtrot" },
      { id: "4", name: "hotel" },
    ];
    const first = pageFromListed(before, { limit: 2 });
    expect(first.items.map((item) => item.name)).toEqual(["bravo", "delta"]);
    // Two new rows: one sorting before the cursor, one after it. An offset
    // pager would now serve "delta" again on the second page.
    const after = [...before, { id: "5", name: "alpha" }, { id: "6", name: "echo" }];
    const second = pageFromListed(after, { limit: 2, cursor: first.nextCursor ?? undefined });
    expect(second.items.map((item) => item.name)).toEqual(["echo", "foxtrot"]);
    const third = pageFromListed(after, { limit: 2, cursor: second.nextCursor ?? undefined });
    expect(third.items.map((item) => item.name)).toEqual(["hotel"]);
    expect(third.nextCursor).toBeNull();
  });

  it("pages 5,000 items in bounded time, serving each id exactly once, in order", () => {
    const items = entities(5000, (index) => `Chat ${(index * 7919) % 5000}`);
    const firstStarted = performance.now();
    const first = pageFromListed(items);
    const firstMs = performance.now() - firstStarted;
    expect(first.items).toHaveLength(DEFAULT_PAGE_LIMIT);
    expect(first.total).toBe(5000);
    // Generous bounds for a shared, loaded box: a first page is one pass and one sort.
    expect(firstMs).toBeLessThan(500);

    const walkStarted = performance.now();
    const pages = walk(items, { limit: MAX_PAGE_LIMIT });
    expect(performance.now() - walkStarted).toBeLessThan(5000);
    expect(pages).toHaveLength(25);
    const served = pages.flat();
    expect(served).toHaveLength(5000);
    expect(new Set(served.map((item) => item.id)).size).toBe(5000);
    const keys = served.map((item) => `${item.name.toLowerCase()}\u0000${item.id}`);
    expect(keys).toEqual(keys.toSorted());
  });

  it("walks a filtered list to the same set a single unpaged filter gives", () => {
    const items = entities(500, (index) => (index % 3 === 0 ? `Match ${index}` : `Other ${index}`));
    const served = walk(items, { limit: 7, query: "match" }).flat();
    expect(served.map((item) => item.id).toSorted()).toEqual(
      items
        .filter((item) => item.name.startsWith("Match"))
        .map((item) => item.id)
        .toSorted(),
    );
  });
});

describe("count and the packer helpers", () => {
  it("counts distinct eligible ids", () => {
    const items: ListedEntity[] = [
      { id: "a", name: "A" },
      { id: "a", name: "A again" },
      { id: "b", name: "B" },
    ];
    expect(countListed(items)).toBe(2);
    expect(countListed(items, new Set(["b", "zzz"]))).toBe(1);
  });

  it("gives the packer default the same answer as its list, eligibility included", async () => {
    const list = vi.fn(async (_selection: "all", _context?: { projectIds?: readonly string[] }) => entities(12));
    const packer = { list };
    const eligible = new Set(["id-00001", "id-00004", "id-00009"]);
    const page = await listPageFromAll(packer, { limit: 2, eligible }, { projectIds: ["p1"] });
    expect(page.total).toBe(3);
    expect(await countFromAll(packer, { projectIds: ["p1"], eligible })).toBe(3);
    expect(await countFromAll(packer)).toBe(12);
    expect(list).toHaveBeenCalledWith("all", { projectIds: ["p1"] });
  });
});

describe("exportSectionOf", () => {
  const cases: Array<[string, SelectionV7, ReturnType<typeof exportSectionOf>]> = [
    ["three project-linked keys", { agents: "all", workspaces: "all", jobs: ["j1"] }, "projectBundle"],
    ["agents", { agents: ["a1"] }, "agents"],
    ["shared skills", { skills: "all" }, "sharedSkills"],
    ["system notes", { systemNotes: ["n1"] }, "sharedSkills"],
    ["jobs", { jobs: "all" }, "flowsJobs"],
    ["flows", { flows: ["w::f"] }, "flowsJobs"],
    ["flow providers", { flowProviders: "all" }, "flowsJobs"],
    ["memory spaces", { memorySystems: "all" }, "memorySpaces"],
    ["workspaces", { workspaces: "all" }, "workspaces"],
    ["scheduled tasks", { scheduledTasks: "all" }, "scheduledTasks"],
    ["contact lists", { contactLists: "all" }, "contacts"],
    ["chats", { chats: "all" }, "chats"],
    ["nothing the sections know", { projects: "all" }, "other"],
    ["an empty selection", {}, "other"],
  ];

  it.each(cases)("files %s", (_label, selection, expected) => {
    expect(exportSectionOf(selection, { kind: "allProjects" })).toBe(expected);
  });

  it("reaches every section the contract names", () => {
    expect(new Set(cases.map(([, , section]) => section))).toEqual(new Set(EXPORT_SECTIONS));
  });

  it("keeps the UI's precedence: agents before chats, flows before memory spaces", () => {
    expect(exportSectionOf({ chats: "all", agents: ["a"] })).toBe("agents");
    expect(exportSectionOf({ memorySystems: "all", flows: "all" })).toBe("flowsJobs");
  });

  it("keeps the UI's rule that a key set to an empty list is present", () => {
    expect(exportSectionOf({ agents: [], chats: "all" })).toBe("agents");
  });

  it("gives a full backup no section", () => {
    expect(exportSectionOf({ agents: "all", instance: "all" }, { kind: "instance" })).toBeNull();
  });

  it("recognises the section and kind names, and nothing else", () => {
    expect(EXPORT_SECTIONS.every((section) => isExportSection(section))).toBe(true);
    expect(isExportSection("toString")).toBe(false);
    expect(isExportSection("Agents")).toBe(false);
    expect(["full", "selective", "all"].every((kind) => isExportListKind(kind))).toBe(true);
    expect(isExportListKind("constructor")).toBe(false);
  });
});

describe("expandImportResolution", () => {
  const diff: EntityDiff[] = [
    { type: "agent", id: "a1", name: "Alpha", action: "collision" },
    { type: "workspace", id: "w1", name: "Work", action: "new" },
    { type: "job", id: "j1", name: "Job", action: "missing_dep", missing: ["agent:gone"] },
    { type: "job", id: "j2", name: "Job two", action: "collision" },
  ];
  const base = {
    missingDeps: "skip" as const,
    projectIdMap: { p1: "p9" },
    entityIdMap: { "agent:a1": "a1-copy" },
    linkExistingToProjects: ["job:j2"],
  };

  it("selects every archive key but the exceptions, in the diff's order", () => {
    const resolution = expandImportResolution(
      { ...base, defaultCollision: "skip", selection: { mode: "all", except: ["workspace:w1", "chat:not-there"] } },
      diff,
    );
    expect(resolution.selectedEntityKeys).toEqual(["agent:a1", "job:j1", "job:j2"]);
    expect(resolution.exceptEntityKeys).toEqual(["workspace:w1"]);
  });

  it("omits exceptEntityKeys when no known archive key is excepted or in some mode", () => {
    const all = expandImportResolution(
      { ...base, defaultCollision: "skip", selection: { mode: "all", except: [] } },
      diff,
    );
    expect(all).not.toHaveProperty("exceptEntityKeys");
    const some = expandImportResolution(
      { ...base, defaultCollision: "skip", selection: { mode: "some", ids: ["agent:a1"] } },
      diff,
    );
    expect(some).not.toHaveProperty("exceptEntityKeys");
  });

  it("selects exactly the keys named in some mode, once each", () => {
    const resolution = expandImportResolution(
      { ...base, defaultCollision: "skip", selection: { mode: "some", ids: ["job:j2", "agent:a1", "job:j2"] } },
      diff,
    );
    expect(resolution.selectedEntityKeys).toEqual(["job:j2", "agent:a1"]);
  });

  it("applies the default collision rule everywhere, with the exceptions on top", () => {
    const resolution = expandImportResolution(
      {
        ...base,
        defaultCollision: "skip",
        collisionExceptions: { "job:j2": "overwrite", "flow:elsewhere": "overwrite" },
        selection: { mode: "all", except: [] },
      },
      diff,
    );
    expect(resolution.perEntity).toEqual({
      "agent:a1": "skip",
      "workspace:w1": "skip",
      "job:j1": "skip",
      "job:j2": "overwrite",
      "flow:elsewhere": "overwrite",
    });
    const overwriteAll = expandImportResolution(
      {
        ...base,
        defaultCollision: "overwrite",
        collisionExceptions: { "agent:a1": "skip" },
        selection: { mode: "all", except: [] },
      },
      diff,
    );
    expect(overwriteAll.perEntity["agent:a1"]).toBe("skip");
    expect(overwriteAll.perEntity["job:j2"]).toBe("overwrite");
  });

  it("carries every other field over unchanged", () => {
    const resolution = expandImportResolution(
      { ...base, defaultCollision: "skip", selection: { mode: "all", except: [] } },
      diff,
    );
    expect(resolution).toMatchObject(base);
    expect(resolution).not.toHaveProperty("defaultCollision");
    expect(resolution).not.toHaveProperty("collisionExceptions");
    expect(resolution).not.toHaveProperty("selection");
  });

  it("keeps a request key such as __proto__ as a key, never as the object's prototype", () => {
    const v7 = JSON.parse(
      '{"missingDeps":"skip","defaultCollision":"skip","collisionExceptions":{"__proto__":"overwrite"},"selection":{"mode":"all","except":[]}}',
    ) as ImportResolutionV7;
    const resolution = expandImportResolution(v7, diff);
    expect(Object.getPrototypeOf(resolution.perEntity)).toBe(Object.prototype);
    expect(Object.hasOwn(resolution.perEntity, "__proto__")).toBe(true);
  });

  it("carries deduplicated exceptChatKinds and refuses invalid kind names", () => {
    const resolution = expandImportResolution(
      {
        ...base,
        defaultCollision: "skip",
        selection: { mode: "all", except: [] },
        exceptChatKinds: ["cron", "helper", "cron"],
      },
      diff,
    );
    expect(resolution.exceptChatKinds).toEqual(["cron", "helper"]);

    const empty = expandImportResolution(
      { ...base, defaultCollision: "skip", selection: { mode: "all", except: [] }, exceptChatKinds: [] },
      diff,
    );
    expect(empty).not.toHaveProperty("exceptChatKinds");

    for (const bad of [["bogus"], "cron", [123]]) {
      expect(() =>
        expandImportResolution(
          {
            ...base,
            defaultCollision: "skip",
            selection: { mode: "all", except: [] },
            exceptChatKinds: bad,
          } as unknown as ImportResolutionV7,
          diff,
        ),
      ).toThrow(/exceptChatKinds/);
    }
  });

  it.each([
    ["an unknown default", { defaultCollision: "merge", selection: { mode: "all", except: [] } }, /defaultCollision/],
    [
      "an unknown exception",
      { defaultCollision: "skip", collisionExceptions: { "job:j2": "keep" }, selection: { mode: "all", except: [] } },
      /collision exception for 'job:j2'/,
    ],
    ["an unknown mode", { defaultCollision: "skip", selection: { mode: "none" } }, /selection.mode/],
    [
      "ids that are not a list",
      { defaultCollision: "skip", selection: { mode: "some", ids: "job:j2" } },
      /selection.ids/,
    ],
  ])("refuses %s", (_label, fields, message) => {
    expect(() => expandImportResolution({ ...base, ...fields } as unknown as ImportResolutionV7, diff)).toThrow(
      message,
    );
  });
});

describe("pageImportItems", () => {
  const diff: EntityDiff[] = [
    { type: "agent", id: "a1", name: "Alpha", action: "collision" },
    {
      type: "workspace",
      id: "w1",
      name: "Work",
      action: "new",
      addedBy: "dependency",
      dependencyReason: "required by agent:a1",
    },
    { type: "job", id: "j1", name: "Nightly", action: "missing_dep", missing: ["agent:gone"], addedBy: "selection" },
    { type: "job", id: "j2", name: "Weekly", action: "collision" },
    { type: "chat", id: "c1", name: "Проект", action: "new" },
  ];

  it("serves the diff's own order as full rows, defaults filled in", () => {
    const page = pageImportItems(diff, { limit: 2 });
    expect(page.items).toEqual([
      {
        type: "agent",
        id: "a1",
        name: "Alpha",
        action: "collision",
        missing: [],
        addedBy: null,
        dependencyReason: null,
      },
      {
        type: "workspace",
        id: "w1",
        name: "Work",
        action: "new",
        missing: [],
        addedBy: "dependency",
        dependencyReason: "required by agent:a1",
      },
    ]);
    expect(page.total).toBe(5);
    const rest = pageImportItems(diff, { limit: 10, cursor: page.nextCursor ?? undefined });
    expect(rest.items.map((item) => item.id)).toEqual(["j1", "j2", "c1"]);
    expect(rest.nextCursor).toBeNull();
  });

  it("filters by action, type and a case-insensitive query, counting only matches", () => {
    expect(pageImportItems(diff, { filter: { action: "collision" } }).items.map((item) => item.id)).toEqual([
      "a1",
      "j2",
    ]);
    expect(pageImportItems(diff, { filter: { type: "job" } }).total).toBe(2);
    expect(pageImportItems(diff, { filter: { query: "проект" } }).items.map((item) => item.id)).toEqual(["c1"]);
    const filteredFirst = pageImportItems(diff, { limit: 1, filter: { type: "job" } });
    const filteredNext = pageImportItems(diff, {
      limit: 1,
      filter: { type: "job" },
      cursor: filteredFirst.nextCursor ?? undefined,
    });
    expect([...filteredFirst.items, ...filteredNext.items].map((item) => item.id)).toEqual(["j1", "j2"]);
    expect(filteredNext.nextCursor).toBeNull();
  });

  it("follows the cursor's item when the diff moved, and refuses one naming an item it no longer has", () => {
    const first = pageImportItems(diff, { limit: 2 });
    const reordered = [diff[4], diff[0], diff[1], diff[2], diff[3]];
    expect(pageImportItems(reordered, { cursor: first.nextCursor ?? undefined }).items.map((item) => item.id)).toEqual([
      "j1",
      "j2",
    ]);
    expect(() => pageImportItems(diff.slice(2), { cursor: first.nextCursor ?? undefined })).toThrow(InvalidCursorError);
  });

  it("populates chatKind on chat rows and filters by excludeChatKinds without dropping other types", () => {
    const mixed: EntityDiff[] = [
      { type: "agent", id: "a1", name: "Alpha", action: "new" },
      { type: "chat", id: "agent:main:aa:user-1", name: "Planning", action: "new", chatKind: "user" },
      { type: "chat", id: "agent:main:subagent:h1:subagent:h2", name: "Deep helper", action: "new" },
      { type: "chat", id: "agent:main:cron:nightly:run:r1", name: "Nightly run", action: "new", chatKind: "cron" },
    ];
    const all = pageImportItems(mixed);
    expect(all.items[0]).not.toHaveProperty("chatKind");
    expect(all.items.slice(1).map((item) => [item.id, item.chatKind])).toEqual([
      ["agent:main:aa:user-1", "user"],
      ["agent:main:subagent:h1:subagent:h2", "helper"],
      ["agent:main:cron:nightly:run:r1", "cron"],
    ]);

    const withoutCronAndHelper = pageImportItems(mixed, { filter: { excludeChatKinds: ["cron", "helper"] } });
    expect(withoutCronAndHelper.items.map((item) => item.id)).toEqual(["a1", "agent:main:aa:user-1"]);
    expect(withoutCronAndHelper.total).toBe(2);

    const onlyChatsAllLeftOut = pageImportItems(mixed, {
      filter: { type: "chat", excludeChatKinds: ["cron", "helper", "user"] },
    });
    expect(onlyChatsAllLeftOut).toEqual({ items: [], nextCursor: null, total: 0 });
  });
});

describe("pageBringsChats", () => {
  const chats: BringsChatEntry[] = Array.from({ length: 5 }, (_, index) => ({
    key: `chat:agent:main:aa:chat-${index}`,
    title: `Chat ${index}`,
    kind: "user",
    projectId: "proj-1",
    projectName: "Work",
  }));

  it("pages chat holdings and rejects cursors from another import, filter or delimiter collision", () => {
    const scopeA = ["imp-a", "user", "work"] as const;
    const page1 = pageBringsChats(chats, { limit: 2, cursorScope: scopeA });
    expect(page1.items.map((chat) => chat.key)).toEqual(["chat:agent:main:aa:chat-0", "chat:agent:main:aa:chat-1"]);
    expect(page1.total).toBe(5);
    expect(page1.nextCursor).toEqual(expect.any(String));

    const page2 = pageBringsChats(chats, { limit: 2, cursor: page1.nextCursor, cursorScope: scopeA });
    expect(page2.items.map((chat) => chat.key)).toEqual(["chat:agent:main:aa:chat-2", "chat:agent:main:aa:chat-3"]);
    expect(page2.nextCursor).toEqual(expect.any(String));

    const page3 = pageBringsChats(chats, { limit: 2, cursor: page2.nextCursor, cursorScope: scopeA });
    expect(page3.items.map((chat) => chat.key)).toEqual(["chat:agent:main:aa:chat-4"]);
    expect(page3.nextCursor).toBeNull();

    // Same session keys in another import or under another filter must reject the cursor.
    expect(() =>
      pageBringsChats(chats, { limit: 2, cursor: page1.nextCursor, cursorScope: ["imp-b", "user", "work"] }),
    ).toThrow(InvalidCursorError);
    expect(() =>
      pageBringsChats(chats, { limit: 2, cursor: page1.nextCursor, cursorScope: ["imp-a", "cron", "work"] }),
    ).toThrow(InvalidCursorError);
    expect(() =>
      pageBringsChats(chats, { limit: 2, cursor: page1.nextCursor, cursorScope: ["imp-a", null, "work"] }),
    ).toThrow(InvalidCursorError);

    // Arbitrary delimiter characters in scope parts cannot collide.
    const trickyA = pageBringsChats(chats, { limit: 2, cursorScope: ["imp-a", null, "a\0b"] });
    expect(() =>
      pageBringsChats(chats, { limit: 2, cursor: trickyA.nextCursor, cursorScope: ["imp-a\0", "a", "b"] }),
    ).toThrow(InvalidCursorError);

    // Cursor naming a chat that disappeared after a re-preview is refused.
    expect(() => pageBringsChats(chats.slice(2), { limit: 2, cursor: page1.nextCursor, cursorScope: scopeA })).toThrow(
      InvalidCursorError,
    );
  });
});
