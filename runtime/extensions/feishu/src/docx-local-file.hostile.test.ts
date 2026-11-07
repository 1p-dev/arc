import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// #94: feishu_doc read any host file with a plain fs.readFile. A local upload is now read only from what the
// requesting session may read, through the protected-path reader, and a refusal never says whether a file exists.

const rootsMock = vi.hoisted(() => vi.fn());
vi.mock("player-one/plugin-sdk/media-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("player-one/plugin-sdk/media-runtime")>()),
  resolveSessionMediaLocalRoots: rootsMock,
}));

import { readDocUploadFile } from "./docx-local-file.js";

let base: string;
let project: string;
let outside: string;
const session = { agentId: "main", sessionKey: "agent:main:web:direct:op" };

beforeAll(async () => {
  base = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "feishu-doc-94-")));
  project = join(base, "project");
  outside = join(base, "outside");
  await fs.mkdir(join(project, "drafts"), { recursive: true });
  await fs.mkdir(outside, { recursive: true });
  await fs.writeFile(join(project, "drafts", "report.txt"), "the report");
  await fs.writeFile(join(outside, "secret.txt"), "TOKEN=hunter2");
  await fs.symlink(join(outside, "secret.txt"), join(project, "drafts", "link-out.txt"));
  await fs.link(join(outside, "secret.txt"), join(project, "drafts", "hard-out.txt"));
  await fs.writeFile(join(project, "drafts", "big.bin"), Buffer.alloc(2048));
});

afterAll(async () => {
  await fs.rm(base, { recursive: true, force: true });
});

beforeEach(() => {
  rootsMock.mockReset();
  rootsMock.mockReturnValue({ roots: [project], workspaceDir: project, projectWorkspaceDir: project });
});

const read = (input: string, maxBytes = 1024) => readDocUploadFile(input, session, maxBytes);

describe("feishu_doc reads a local upload only from what the session may read (#94)", () => {
  it("reads a file in the chat's workspace by absolute path, and asks the session's roots", async () => {
    const got = await read(join(project, "drafts", "report.txt"));
    expect(got.buffer.toString()).toBe("the report");
    expect(got.fileName).toBe("report.txt");
    expect(rootsMock).toHaveBeenCalledWith(
      expect.objectContaining({ agentId: "main", sessionKey: session.sessionKey }),
    );
  });

  it("reads a relative path from the chat's workspace", async () => {
    expect((await read("./drafts/report.txt")).buffer.toString()).toBe("the report");
  });

  it.each([
    ["a relative step out", "../outside/secret.txt"],
    ["a deeper step out", "./drafts/../../outside/secret.txt"],
    ["an absolute path outside", () => join(outside, "secret.txt")],
    ["the live config's kind of path", "/etc/passwd"],
    ["a symlink out of the workspace", () => join(project, "drafts", "link-out.txt")],
    ["a hard link to a file outside", () => join(project, "drafts", "hard-out.txt")],
    ["home", "~/.1p/1p.json"],
  ])("refuses %s", async (_name, input) => {
    const path = typeof input === "function" ? input() : input;
    await expect(read(path)).rejects.toThrow();
  });

  it("refuses a missing file outside the roots the same way as an existing one, so a refusal says nothing about it", async () => {
    const existing = await read(join(outside, "secret.txt")).then(
      () => "read",
      (err: Error) => err.message,
    );
    const missing = await read(join(outside, "no-such-file.txt")).then(
      () => "read",
      (err: Error) => err.message,
    );
    expect(typeof existing).toBe("string");
    expect(typeof missing).toBe("string");
    const shape = (message: string) => message.replaceAll(/secret\.txt|no-such-file\.txt/g, "<name>");
    expect(shape(missing)).toBe(shape(existing));
  });

  it("refuses a link to a missing file outside the same way as a link to an existing one", async () => {
    await fs.symlink(join(outside, "secret.txt"), join(project, "drafts", "probe-existing"));
    await fs.symlink(join(outside, "no-such-file.txt"), join(project, "drafts", "probe-missing"));
    const existing = await read(join(project, "drafts", "probe-existing")).then(
      () => "read",
      (err: Error) => err.message,
    );
    const missing = await read(join(project, "drafts", "probe-missing")).then(
      () => "read",
      (err: Error) => err.message,
    );
    const shape = (message: string) => message.replaceAll(/probe-existing|probe-missing/g, "<name>");
    expect(shape(missing)).toBe(shape(existing));
  });

  it("refuses a path through a linked folder that is missing the same way as through one that exists", async () => {
    await fs.mkdir(join(outside, "private"), { recursive: true });
    await fs.writeFile(join(outside, "private", "x"), "private");
    await fs.symlink(join(outside, "private"), join(project, "dir-existing"));
    await fs.symlink(join(outside, "no-such-dir"), join(project, "dir-missing"));
    const existing = await read(join(project, "dir-existing", "x")).then(
      () => "read",
      (err: Error) => err.message,
    );
    const missing = await read(join(project, "dir-missing", "x")).then(
      () => "read",
      (err: Error) => err.message,
    );
    const shape = (message: string) => message.replaceAll(/dir-existing|dir-missing/g, "<name>");
    expect(shape(missing)).toBe(shape(existing));
    expect(existing).not.toContain("private");
  });

  it("refuses a file over the size limit", async () => {
    await expect(read(join(project, "drafts", "big.bin"), 1024)).rejects.toThrow();
  });

  it("refuses a relative path when the chat has no workspace", async () => {
    rootsMock.mockReturnValue({ roots: [project] });
    await expect(read("./drafts/report.txt")).rejects.toThrow(/no workspace/);
  });
});
