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

vi.mock("../../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/config.js")>()),
  loadConfig: () => ({}),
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

  it("writes the embeddings lists like any other kind's: no index stands on them to ask about", async () => {
    const set = await call("routing.kind.set", { kind: "embedding", routable: ["gemini/b"], notRoutable: [] });
    expect(set[0]).toBe(true);
    expect(readKindLists("embedding").routable).toEqual(["gemini/b"]);
    expect((await call("routing.kind.reset", { kind: "embedding" }))[0]).toBe(true);
    expect(readKindLists("embedding")).toEqual({ routable: [], notRoutable: [] });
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
