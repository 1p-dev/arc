/**
 * The two lists of a kind that is not chat, over the routing RPCs (routable
 * model lists plan, phase 4): the page writes both lists whole, reset returns
 * the kind to its default order, and a kind with no lists is refused. Real
 * handlers over a real routing store.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeRoutingStore, readKindLists, setRoutingDbPathForTests } from "../../agents/routing/store.js";
import { routingKindListsHandlers } from "./routing-kind-lists.js";

const rebuild = vi.hoisted(() => ({
  moved: [] as Array<{ agentId: string; built: unknown; wants: unknown }>,
  started: vi.fn(async () => ({ started: [], skipped: [] })),
}));

vi.mock("../../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/config.js")>()),
  loadConfig: () => ({}),
}));
vi.mock("../../memory/embedding-rebuild.js", () => ({
  indexesMovedBy: () => rebuild.moved,
  startEmbeddingRebuild: rebuild.started,
}));

type Reply = [
  boolean,
  Record<string, unknown>?,
  { message?: string; details?: { reason?: string; indexes?: unknown[] } }?,
];

// The Providers and model pages' own connection: lifting a block, which a reset does, is the operator's.
const operatorUi = {
  connect: {
    client: { id: "player-one-control-ui", displayName: "Player One", version: "1", platform: "test", mode: "ui" },
  },
} as never;

async function call(method: keyof typeof routingKindListsHandlers, params: unknown): Promise<Reply> {
  const respond = vi.fn();
  await routingKindListsHandlers[method]({
    params,
    respond: respond as never,
    context: {} as never,
    client: operatorUi,
    req: { type: "req", id: "req-1", method },
    isWebchatConnect: () => false,
  } as never);
  return respond.mock.calls[0] as Reply;
}

describe("a kind's two lists over the routing RPCs", () => {
  let root: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "routing-kind-lists-"));
    setRoutingDbPathForTests(path.join(root, "routing.db"));
  });
  afterEach(() => {
    closeRoutingStore();
    setRoutingDbPathForTests(null);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("writes both lists whole, in order, and reset returns the kind to its default order", async () => {
    const set = await call("routing.kind.set", {
      kind: "judgement",
      routable: ["b/2", "a/1"],
      notRoutable: ["c/3"],
    });
    expect(set[0]).toBe(true);
    expect(readKindLists("judgement")).toEqual({ routable: ["b/2", "a/1"], notRoutable: ["c/3"] });
    const reset = await call("routing.kind.reset", { kind: "judgement" });
    expect(reset[0]).toBe(true);
    expect(readKindLists("judgement")).toEqual({ routable: [], notRoutable: [] });
  });

  it("takes the media kinds' lists, keeping each apart", async () => {
    for (const kind of [
      "image-generation",
      "image-description",
      "video-description",
      "transcription",
      "spoken-replies",
    ]) {
      const set = await call("routing.kind.set", { kind, routable: [`${kind}/row`], notRoutable: [] });
      expect(set[0], kind).toBe(true);
      expect(readKindLists(kind).routable).toEqual([`${kind}/row`]);
    }
    expect((await call("routing.kind.reset", { kind: "transcription" }))[0]).toBe(true);
    expect(readKindLists("transcription")).toEqual({ routable: [], notRoutable: [] });
    expect(readKindLists("image-generation").routable).toEqual(["image-generation/row"]);
  });

  describe("embeddings, a bound kind", () => {
    const OPENAI_INDEX = {
      agentId: "main",
      built: { provider: "openai", model: "a" },
      wants: { provider: "gemini", model: "b" },
    };

    beforeEach(() => {
      rebuild.moved = [];
      rebuild.started.mockClear();
    });

    it("writes the lists freely when no index would be left on another model, and starts no rebuild", async () => {
      const set = await call("routing.kind.set", { kind: "embedding", routable: ["gemini/b"], notRoutable: [] });
      expect(set[0]).toBe(true);
      expect(readKindLists("embedding").routable).toEqual(["gemini/b"]);
      expect(rebuild.started).not.toHaveBeenCalled();
    });

    it("asks before a new first row would leave an index on another model: nothing is written, and the agents are named", async () => {
      rebuild.moved = [OPENAI_INDEX];
      const set = await call("routing.kind.set", { kind: "embedding", routable: ["gemini/b"], notRoutable: [] });
      expect(set[0]).toBe(false);
      expect(set[2]?.details?.reason).toBe("embedding_rebuild_needs_confirmation");
      expect(set[2]?.details?.indexes).toEqual([OPENAI_INDEX]);
      expect(readKindLists("embedding")).toEqual({ routable: [], notRoutable: [] });
      expect(rebuild.started).not.toHaveBeenCalled();
      // A reset that would change the first row asks the same.
      const reset = await call("routing.kind.reset", { kind: "embedding" });
      expect(reset[0]).toBe(false);
      expect(reset[2]?.details?.reason).toBe("embedding_rebuild_needs_confirmation");
    });

    it("writes and starts the rebuild once the operator confirms, and a confirmation that is not true is no confirmation", async () => {
      rebuild.moved = [OPENAI_INDEX];
      const refused = await call("routing.kind.set", {
        kind: "embedding",
        routable: ["gemini/b"],
        notRoutable: [],
        confirmRebuild: false,
      });
      expect(refused[0]).toBe(false);
      expect(rebuild.started).not.toHaveBeenCalled();
      const set = await call("routing.kind.set", {
        kind: "embedding",
        routable: ["gemini/b"],
        notRoutable: [],
        confirmRebuild: true,
      });
      expect(set[0]).toBe(true);
      expect(readKindLists("embedding").routable).toEqual(["gemini/b"]);
      // Only the indexes the operator was asked about, on the models they were shown.
      expect(rebuild.started).toHaveBeenCalledWith({
        cfg: {},
        confirmed: true,
        targets: [{ agentId: "main", to: { provider: "gemini", model: "b" } }],
      });
    });

    it("never asks about, or rebuilds for, another kind", async () => {
      rebuild.moved = [OPENAI_INDEX];
      const set = await call("routing.kind.set", { kind: "live-voice", routable: ["openai"], notRoutable: [] });
      expect(set[0]).toBe(true);
      expect(rebuild.started).not.toHaveBeenCalled();
    });
  });

  it("keeps each kind's lists apart", async () => {
    await call("routing.kind.set", { kind: "web-search", routable: ["brave"], notRoutable: [] });
    expect(readKindLists("judgement")).toEqual({ routable: [], notRoutable: [] });
    expect(readKindLists("web-search").routable).toEqual(["brave"]);
  });

  it("refuses a kind that has no lists, and params that are not row keys", async () => {
    const unknownKind = await call("routing.kind.set", { kind: "speech", routable: [], notRoutable: [] });
    expect(unknownKind[0]).toBe(false);
    expect(unknownKind[2]?.message).toContain("no routable lists");
    expect((await call("routing.kind.reset", { kind: "chat" }))[0]).toBe(false);
    expect((await call("routing.kind.set", { kind: "judgement", routable: [""], notRoutable: [] }))[0]).toBe(false);
    expect((await call("routing.kind.set", { kind: "judgement", routable: [] }))[0]).toBe(false);
    expect(readKindLists("judgement")).toEqual({ routable: [], notRoutable: [] });
  });
});
