import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { GatewayClient } from "@/gateway/client";
import { uploadChatAttachment } from "@/lib/chat-attachment-store";

vi.mock("@/gateway/workspaceLookup", () => ({
  findWorkspace: vi.fn(async () => ({ id: "workspace-names" })),
}));

const gateway = {
  httpBaseUrl: "https://gateway.test",
  token: "test-token",
  onStatus: vi.fn(() => () => {}),
} as unknown as GatewayClient;

const FOLDER = "attachments/2026/dec/24/";

/** The paths the page asked to store at, in order, answered as the runtime does: 409 for one already taken. */
let asked: string[];
let taken: Set<string>;

beforeEach(() => {
  asked = [];
  taken = new Set();
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (!String(input).includes("/workspace-upload/start")) return Response.json({ size: 0 });
    const { path } = JSON.parse(String(init?.body)) as { path: string };
    asked.push(path);
    if (taken.has(path)) {
      return Response.json({ error: "workspace_file_exists", message: "workspace_file_exists" }, { status: 409 });
    }
    taken.add(path);
    return Response.json({ uploadId: `upload-${asked.length}`, receivedBytes: 0, totalBytes: 0 });
  }));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** An empty file: it needs no chunk, only the start and the end of the upload. */
function upload(fileName: string) {
  return uploadChatAttachment(gateway, "names-agent", {
    fileName,
    mimeType: "image/png",
    file: new Blob([]),
    now: new Date(2026, 11, 24),
  });
}

describe("where an attachment is stored", () => {
  it("is free on the first try, and the file keeps its own name there and in the chat", async () => {
    const refs = [await upload("image.png"), await upload("image.png")];

    expect(asked).toHaveLength(2);
    expect(new Set(asked).size).toBe(2);
    for (const [index, ref] of refs.entries()) {
      expect(ref.path).toBe(asked[index]);
      expect(ref.path).toMatch(/^attachments\/2026\/dec\/24\/[0-9a-f]{8}\/image\.png$/);
      expect(ref.fileName).toBe("image.png");
    }
  });

  it("tries another folder when the runtime says that the file is already in that one", async () => {
    const folders = [0x11, 0x11, 0x22];
    vi.spyOn(crypto, "getRandomValues").mockImplementation((array) => {
      (array as Uint8Array).fill(folders.shift() ?? 0x33);
      return array;
    });

    await upload("image.png");
    const second = await upload("image.png");

    expect(asked).toEqual([
      `${FOLDER}11111111/image.png`,
      `${FOLDER}11111111/image.png`,
      `${FOLDER}22222222/image.png`,
    ]);
    expect(second).toMatchObject({ path: `${FOLDER}22222222/image.png`, fileName: "image.png" });
  });

  it.each([".settings", "archive.tar.gz", "README"])("leaves the whole name of %s as it is", async (name) => {
    const ref = await upload(name);

    expect(ref.path.split("/").at(-1)).toBe(name);
    expect(ref.fileName).toBe(name);
  });
});
