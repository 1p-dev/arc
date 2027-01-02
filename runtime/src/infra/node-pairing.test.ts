import fsPromises, { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test, vi } from "vitest";
import { approveNodePairing, getPairedNode, requestNodePairing, verifyNodeToken } from "./node-pairing.js";

async function setupPairedNode(baseDir: string): Promise<string> {
  const request = await requestNodePairing(
    {
      nodeId: "node-1",
      platform: "darwin",
      commands: ["system.run"],
    },
    baseDir,
  );
  await approveNodePairing(request.request.requestId, baseDir);
  const paired = await getPairedNode("node-1", baseDir);
  expect(paired).not.toBeNull();
  if (!paired) {
    throw new Error("expected node to be paired");
  }
  return paired.token;
}

describe("node pairing tokens", () => {
  test("reuses existing pending requests for the same node", async () => {
    const baseDir = await mkdtemp(join(tmpdir(), "player-one-node-pairing-"));
    const first = await requestNodePairing(
      {
        nodeId: "node-1",
        platform: "darwin",
      },
      baseDir,
    );
    const second = await requestNodePairing(
      {
        nodeId: "node-1",
        platform: "darwin",
      },
      baseDir,
    );

    expect(first.created).toBe(true);
    expect(second.created).toBe(false);
    expect(second.request.requestId).toBe(first.request.requestId);
  });

  test("generates base64url node tokens with 256-bit entropy output length", async () => {
    const baseDir = await mkdtemp(join(tmpdir(), "player-one-node-pairing-"));
    const token = await setupPairedNode(baseDir);
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(Buffer.from(token, "base64url")).toHaveLength(32);
  });

  test("verifies token and rejects mismatches", async () => {
    const baseDir = await mkdtemp(join(tmpdir(), "player-one-node-pairing-"));
    const token = await setupPairedNode(baseDir);
    await expect(verifyNodeToken("node-1", token, baseDir)).resolves.toEqual({
      ok: true,
      node: expect.objectContaining({ nodeId: "node-1" }),
    });
    await expect(verifyNodeToken("node-1", "x".repeat(token.length), baseDir)).resolves.toEqual({
      ok: false,
    });
  });

  test("treats multibyte same-length token input as mismatch without throwing", async () => {
    const baseDir = await mkdtemp(join(tmpdir(), "player-one-node-pairing-"));
    const token = await setupPairedNode(baseDir);
    const multibyteToken = "é".repeat(token.length);
    expect(Buffer.from(multibyteToken).length).not.toBe(Buffer.from(token).length);

    await expect(verifyNodeToken("node-1", multibyteToken, baseDir)).resolves.toEqual({
      ok: false,
    });
  });

  test("propagates a lasting EACCES read error on nodes/paired.json without overwriting the file", async () => {
    const baseDir = await mkdtemp(join(tmpdir(), "player-one-node-pairing-"));
    await setupPairedNode(baseDir);
    const pairedPath = join(baseDir, "nodes", "paired.json");
    const before = await readFile(pairedPath, "utf8");

    const originalReadFile = fsPromises.readFile.bind(fsPromises);
    const readSpy = vi.spyOn(fsPromises, "readFile").mockImplementation(((
      filePath: Parameters<typeof fsPromises.readFile>[0],
      options?: Parameters<typeof fsPromises.readFile>[1],
    ) => {
      if (typeof filePath === "string" && filePath === pairedPath) {
        const err = new Error(`EACCES: ${pairedPath}`) as NodeJS.ErrnoException;
        err.code = "EACCES";
        err.path = pairedPath;
        return Promise.reject(err);
      }
      return originalReadFile(filePath, options);
    }) as typeof fsPromises.readFile);

    try {
      await expect(getPairedNode("node-1", baseDir)).rejects.toMatchObject({ code: "EACCES" });
      await expect(requestNodePairing({ nodeId: "node-2", platform: "darwin" }, baseDir)).rejects.toMatchObject({
        code: "EACCES",
      });
    } finally {
      readSpy.mockRestore();
    }

    expect(await readFile(pairedPath, "utf8")).toBe(before);
  });
});

describe("a node paired before the rename (ruling 45)", () => {
  test("reads its stored Sidekick caps under the new namespace", async () => {
    const baseDir = await mkdtemp(join(tmpdir(), "player-one-node-pairing-"));
    await mkdir(join(baseDir, "nodes"), { recursive: true });
    // Literal on purpose: the namespace an older Sidekick declared, as stored.
    const stored = {
      "node-old": {
        nodeId: "node-old",
        token: "t",
        caps: ["rider.mode:observe", "rider.surface:desktop", "vault.substitute"],
        createdAtMs: 1,
        approvedAtMs: 1,
      },
    };
    await writeFile(join(baseDir, "nodes", "paired.json"), JSON.stringify(stored), "utf8");

    const node = await getPairedNode("node-old", baseDir);

    expect(node?.caps).toEqual(["sidekick.mode:observe", "sidekick.surface:desktop", "vault.substitute"]);
  });
});
