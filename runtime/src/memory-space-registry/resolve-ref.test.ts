import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import type { ContextSource } from "../context-sources/service.js";
import type { MemorySystemRow } from "../knowledge/memory-systems.js";
import type { RefDeps } from "./ref.js";
import type { ConnectedMemorySpace, InstanceMemorySpace, MemorySpace } from "./registry.js";
import { resolveMemorySpaceRef, type RefFacts } from "./resolve-ref.js";

// Frank, 2026-11-20: one ref for every memory space; the older forms stay
// accepted as input for ever. A ref resolves only to a space this instance
// already holds or an account already registered here; a ref from another
// system never makes the instance contact the server it names, and loopback
// and link-local servers are never contacted.

const NOTES_ID = "6b1d2a3c-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
const FOLD_SPACE = "team-notes";
const PROJECT_ID = "8f0e2c1a-7c4b-4b8e-9b0e-2f1d3c4b5a69";

function source(id: string, slug: string, backend?: string): ContextSource {
  return {
    id,
    type: "fold",
    name: slug,
    description: null,
    config: { slug, ...(backend ? { backend } : {}) },
    createdAt: "",
    updatedAt: "",
  };
}

const notes: InstanceMemorySpace = {
  kind: "instance",
  id: NOTES_ID,
  provider: "fold-community",
  spaceId: NOTES_ID,
  slug: "notes",
  title: "notes",
  system: { slug: "notes", memory_id: NOTES_ID } as MemorySystemRow,
  indexMade: null,
};
const foldSpace: ConnectedMemorySpace = {
  kind: "connected",
  id: "reg-fold",
  provider: "fold-cloud",
  spaceId: FOLD_SPACE,
  title: "Team",
  account: "acc-fold",
  indexSource: "manual-fold:a",
};
const community: ConnectedMemorySpace = {
  kind: "connected",
  id: "reg-community",
  provider: "fold-community",
  spaceId: PROJECT_ID,
  title: "Research",
  account: "acc-community",
  indexSource: "manual-fold:b",
};

const sources = [
  source("fold:notes-fold", "notes-fold"),
  source("manual-fold:a", FOLD_SPACE, "fold-spaces"),
  source("manual-fold:b", "research"),
  source("fold:code", "code"),
];

const deps: RefDeps = {
  publicOrigin: () => "https://arc.example.com",
  accountUrl: (id) => (id === "acc-community" ? "https://fold.example.com" : "https://fold.1p.dev"),
};

function facts(over: Partial<RefFacts> = {}): RefFacts {
  const spaces: MemorySpace[] = [notes, foldSpace, community];
  return {
    spaces,
    sources,
    spaceSources: {
      sourceOf: new Map([
        [NOTES_ID, "fold:notes-fold"],
        ["reg-fold", "manual-fold:a"],
        ["reg-community", "manual-fold:b"],
      ]),
      spaceOf: new Map<string, MemorySpace>([
        ["fold:notes-fold", notes],
        ["manual-fold:a", foldSpace],
        ["manual-fold:b", community],
      ]),
    },
    listStep: "list the spaces with memory_spaces",
    deps,
    ...over,
  };
}

function spaceIdOf(input: string, given = facts()): string | null {
  const resolved = resolveMemorySpaceRef(input, given);
  return resolved.ok && resolved.target.kind === "space" ? resolved.target.space.id : null;
}

let fetchSpy: MockInstance;
beforeEach(() => {
  fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
    throw new Error("resolving a ref must never contact anything");
  });
});
afterEach(() => {
  expect(fetchSpy).not.toHaveBeenCalled();
  vi.restoreAllMocks();
});

describe("the new refs resolve to what this instance holds", () => {
  it.each([
    ["the instance's own space", `arc://arc.example.com/${NOTES_ID}`, NOTES_ID],
    ["its host in another case and :443", `arc://ARC.example.com:443/${NOTES_ID}`, NOTES_ID],
    ["a fold space", `fold-space:${FOLD_SPACE}`, "reg-fold"],
    [
      "a Fold Community project at its account's server",
      `fold-community://fold.example.com/${PROJECT_ID}`,
      "reg-community",
    ],
    ["a project id in upper case", `fold-community://fold.example.com/${PROJECT_ID.toUpperCase()}`, "reg-community"],
  ])("%s", (_what, input, id) => {
    expect(spaceIdOf(input)).toBe(id);
  });

  it("carries a file ref's path, judged, and its lines", () => {
    const resolved = resolveMemorySpaceRef(`arc://arc.example.com/${NOTES_ID}/inbox/a.md#L3-9`, facts());
    expect(resolved.ok && resolved.file).toEqual({ path: "inbox/a.md", judged: true, lines: { start: 3, end: 9 } });
  });

  it("matches arc:// UUID space ids case-insensitively while keeping non-UUID ids exact", () => {
    const upperUuid = NOTES_ID.toUpperCase();
    const upperSpace: InstanceMemorySpace = {
      ...notes,
      id: upperUuid,
      spaceId: upperUuid,
      system: { slug: "notes", memory_id: upperUuid } as MemorySystemRow,
    };
    const opaqueSpace: InstanceMemorySpace = {
      ...notes,
      id: "m-1Abc",
      spaceId: "m-1Abc",
      slug: "opaque",
      system: { slug: "opaque", memory_id: "m-1Abc" } as MemorySystemRow,
    };
    const given = facts({
      spaces: [upperSpace, opaqueSpace, foldSpace, community],
      spaceSources: {
        sourceOf: new Map([
          [upperUuid, "fold:notes-fold"],
          ["m-1Abc", "fold:code"],
        ]),
        spaceOf: new Map<string, MemorySpace>([
          ["fold:notes-fold", upperSpace],
          ["fold:code", opaqueSpace],
        ]),
      },
    });

    // Lowercase canonical ref and uppercase input both resolve to the stored uppercase UUID.
    expect(spaceIdOf(`arc://arc.example.com/${NOTES_ID}`, given)).toBe(upperUuid);
    expect(spaceIdOf(`arc://arc.example.com/${upperUuid}`, given)).toBe(upperUuid);

    // Non-UUID opaque ids stay case-sensitive.
    expect(spaceIdOf("arc://arc.example.com/m-1Abc", given)).toBe("m-1Abc");
    expect(spaceIdOf("arc://arc.example.com/m-1abc", given)).toBeNull();
  });
});

describe("a ref from elsewhere names nothing here and contacts nothing", () => {
  it.each([
    ["another Arc instance", `arc://other.example.com/${NOTES_ID}`, "memory_space_elsewhere"],
    ["a fold space not connected here", "fold-space:other-space", "memory_space_not_here"],
    [
      "a project on a server no account here is at",
      `fold-community://evil.example.com/${PROJECT_ID}`,
      "memory_space_not_here",
    ],
    ["a loopback server", `fold-community://127.0.0.1:8765/${PROJECT_ID}`, "memory_space_not_here"],
    ["a link-local server", `fold-community://169.254.169.254/${PROJECT_ID}`, "memory_space_not_here"],
    ["a loopback Arc", `arc://127.0.0.1/${NOTES_ID}`, "memory_space_elsewhere"],
  ])("%s", (_what, input, code) => {
    const resolved = resolveMemorySpaceRef(input, facts());
    expect(resolved.ok).toBe(false);
    expect(!resolved.ok && resolved.code).toBe(code);
  });

  it("says an arc ref names no space here when the instance has no public address", () => {
    const resolved = resolveMemorySpaceRef(
      `arc://arc.example.com/${NOTES_ID}`,
      facts({ deps: { ...deps, publicOrigin: () => undefined } }),
    );
    expect(!resolved.ok && resolved.code).toBe("memory_space_not_here");
  });
});

describe("every older form resolves as ruled", () => {
  it.each([
    ["fold:<slug> of a Fold Community source", "fold:notes-fold", NOTES_ID],
    ["fold:<slug> of an instance space's slug with no such source", "fold:notes", NOTES_ID],
    ["fold-source and manual-fold ids", "manual-fold:b", "reg-community"],
    ["a row id", "fold:notes-fold inbox/a.md:3-9", NOTES_ID],
    ["the MCP server's memory ref", "notes:inbox/a.md#L3", NOTES_ID],
    ["a bare slug", "notes", NOTES_ID],
    ["a bare registry id", "reg-fold", "reg-fold"],
  ])("%s", (_what, input, id) => {
    expect(spaceIdOf(input)).toBe(id);
  });

  it("reads a slug that collides with a Fold Community source as the source", () => {
    // A plain code index tagged fold:notes, and an instance space slugged notes: the source wins.
    const colliding = facts({ sources: [...sources, source("fold:notes", "notes")] });
    const resolved = resolveMemorySpaceRef("fold:notes", colliding);
    expect(resolved.ok && resolved.target.kind).toBe("source");
    expect(resolved.ok && resolved.target.kind === "source" && resolved.target.source.id).toBe("fold:notes");
  });

  it("never reads legacy fold:<slug> as a fold space, and refuses one that names nothing", () => {
    // The fold space's source is tagged by its id, but legacy tags are Fold Community's.
    const resolved = resolveMemorySpaceRef(`fold:${FOLD_SPACE}`, facts());
    expect(!resolved.ok && resolved.code).toBe("memory_space_not_here");
  });

  it("keeps a legacy file path unjudged, for the reader to confine", () => {
    const resolved = resolveMemorySpaceRef("notes:../../etc/passwd", facts());
    expect(resolved.ok && resolved.file).toEqual({ path: "../../etc/passwd", judged: false });
  });
});

describe("a refusal says what was tried and what to do", () => {
  it("quotes the input, gives a stable code and the list step", () => {
    const resolved = resolveMemorySpaceRef("no such‮thing", facts());
    expect(resolved.ok).toBe(false);
    if (!resolved.ok) {
      expect(resolved.code).toBe("not_a_memory_ref");
      expect(resolved.message).toContain('"no such\\u202ething"');
      expect(resolved.next).toBe("List the spaces with memory_spaces");
    }
  });
});
