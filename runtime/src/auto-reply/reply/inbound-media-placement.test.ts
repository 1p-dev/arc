import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { placeInboundFile } from "./inbound-media-placement.js";

const CONTENT = "same attachment bytes";

describe("placeInboundFile with refuseLinkedFolders", () => {
  let root: string;
  let workspace: string;
  let source: string;

  beforeEach(() => {
    root = fsSync.realpathSync(fsSync.mkdtempSync(path.join(os.tmpdir(), "inbound-placement-")));
    workspace = path.join(root, "workspace");
    fsSync.mkdirSync(workspace, { recursive: true });
    source = path.join(root, "plan.pdf");
    fsSync.writeFileSync(source, CONTENT);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fsSync.rmSync(root, { recursive: true, force: true });
  });

  it("refuses with ELINKEDFOLDER when a folder on the way becomes a link before reuse", async () => {
    const relativeDir = "media/inbound/chat-1/operator";
    const targetDir = path.join(workspace, ...relativeDir.split("/"));
    const otherDir = path.join(workspace, "KNOWLEDGE", "other");
    fsSync.mkdirSync(targetDir, { recursive: true });
    fsSync.mkdirSync(otherDir, { recursive: true });
    fsSync.writeFileSync(path.join(otherDir, "plan.pdf"), CONTENT);

    const realLstat = fs.lstat.bind(fs);
    let swapped = false;
    vi.spyOn(fs, "lstat").mockImplementation(((target: Parameters<typeof fs.lstat>[0], ...rest: unknown[]) => {
      if (!swapped && String(target).endsWith(`${path.sep}plan.pdf`)) {
        swapped = true;
        fsSync.rmSync(targetDir, { recursive: true, force: true });
        fsSync.symlinkSync(otherDir, targetDir);
      }
      return (realLstat as (...args: unknown[]) => ReturnType<typeof fs.lstat>)(target, ...rest);
    }) as typeof fs.lstat);

    await expect(
      placeInboundFile({
        source,
        workspaceDir: workspace,
        relativeDir,
        maxBytes: 1024,
        refuseLinkedFolders: true,
      }),
    ).rejects.toMatchObject({ code: "ELINKEDFOLDER" });
    expect(swapped).toBe(true);
  });

  it("writes under the next free name instead of reusing a hardlinked file", async () => {
    const relativeDir = "media/inbound/chat-1/operator";
    const targetDir = path.join(workspace, ...relativeDir.split("/"));
    const otherFile = path.join(workspace, "KNOWLEDGE", "other.pdf");
    fsSync.mkdirSync(targetDir, { recursive: true });
    fsSync.mkdirSync(path.dirname(otherFile), { recursive: true });
    fsSync.writeFileSync(otherFile, CONTENT);
    fsSync.linkSync(otherFile, path.join(targetDir, "plan.pdf"));

    const placed = await placeInboundFile({
      source,
      workspaceDir: workspace,
      relativeDir,
      maxBytes: 1024,
      refuseLinkedFolders: true,
    });

    expect(placed).toEqual({ ok: true, relativePath: `${relativeDir}/plan-1.pdf` });
    const created = path.join(targetDir, "plan-1.pdf");
    expect(fsSync.readFileSync(created, "utf8")).toBe(CONTENT);
    expect(fsSync.lstatSync(created).nlink).toBe(1);
  });

  it("reuses an identical regular file inside a real folder on retry", async () => {
    const relativeDir = "media/inbound/chat-1/operator";
    const first = await placeInboundFile({
      source,
      workspaceDir: workspace,
      relativeDir,
      maxBytes: 1024,
      refuseLinkedFolders: true,
    });
    const again = await placeInboundFile({
      source,
      workspaceDir: workspace,
      relativeDir,
      maxBytes: 1024,
      refuseLinkedFolders: true,
    });

    expect(first).toEqual({ ok: true, relativePath: `${relativeDir}/plan.pdf` });
    expect(again).toEqual(first);
    expect(fsSync.readdirSync(path.join(workspace, ...relativeDir.split("/")))).toEqual(["plan.pdf"]);
  });

  it("fails with the underlying error instead of ENAMECLASH when an existing file or folder is unreadable", async () => {
    const relativeDir = "media/inbound/chat-1/operator";
    const targetDir = path.join(workspace, ...relativeDir.split("/"));
    fsSync.mkdirSync(targetDir, { recursive: true });
    fsSync.writeFileSync(path.join(targetDir, "plan.pdf"), CONTENT);

    const openSpy = vi
      .spyOn(fs, "open")
      .mockRejectedValue(Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" }));

    await expect(
      placeInboundFile({
        source,
        workspaceDir: workspace,
        relativeDir,
        maxBytes: 1024,
        refuseLinkedFolders: true,
      }),
    ).rejects.toMatchObject({ code: "EACCES" });
    expect(openSpy).toHaveBeenCalledTimes(1);
  });
});
