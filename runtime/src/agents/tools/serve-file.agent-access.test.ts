/**
 * serve_file's `serve` publishes only what the calling agent could read
 * through its own workspace tools (#864).
 *
 * The action took any absolute path and published it at an unauthenticated
 * URL: another project's files, the gateway config, the credential stores.
 * It now resolves the real path, needs it inside a workspace the caller may
 * use (asked of the workspace access layer, which is stubbed here with two
 * workspaces: the agent's own and another project's) and inside that
 * workspace's real root, and refuses the gateway's protected stores even
 * inside one. The runtime's own serves (write_and_serve's copy, the WhatsApp
 * QR, backup export parts) go through `serveFilePath`, which the tool never
 * reaches with an agent's path.
 *
 * `write_and_serve` writes the agent's content under the agent's file name in
 * the runtime's serve folder, and the serve deletes that file when it ends. The
 * name is one plain file name, and the file is created inside the serve folder
 * or not at all.
 *
 * `list` and `remove` act on the calling agent's own serves only. The store is
 * process-wide and a served link needs no session, so the runtime's own serves
 * (a login QR, a backup part) and other agents' serves stay out of both.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const roots = vi.hoisted(() => ({ own: "", other: "" }));

vi.mock("../../workspaces/access.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../workspaces/access.js")>()),
  requireWorkspacePathAccess: async (target: string) => {
    const inside = (root: string) => target === root || target.startsWith(`${root}${path.sep}`);
    if (roots.own && inside(roots.own)) {
      return { workspace: { id: "ws-own", localPath: roots.own }, basePath: undefined, entitlement: "workspace" };
    }
    if (roots.other && inside(roots.other)) {
      throw new Error("workspace_access_required");
    }
    throw new Error(`workspace_not_found_or_inaccessible: '${target}' is not inside any Workspace`);
  },
}));
vi.mock("./host-site.js", () => ({
  tryServeMountedSite: async () => false,
  tryServeMountedSitePost: async () => false,
}));

import { resolveManagedPlayerOneTmpDir } from "../../infra/managed-temp.js";
import { createServeFileTool, extendServedFile, getServedFile, serveFilePath } from "./serve-file.js";

let base: string;
const previous = {
  PLAYER_ONE_STATE_DIR: process.env.PLAYER_ONE_STATE_DIR,
  PLAYER_ONE_CONFIG_PATH: process.env.PLAYER_ONE_CONFIG_PATH,
};

async function serve(pathArg: string, extra: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const result = await createServeFileTool({ agentId: "writer", sessionKey: "agent:writer:main" }).execute("call", {
    action: "serve",
    path: pathArg,
    ...extra,
  });
  return JSON.parse(result.content[0].text) as Record<string, unknown>;
}

function write(file: string, text: string): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}

beforeEach(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "serve-file-agent-access-")));
  roots.own = path.join(base, "workspaces", "own");
  roots.other = path.join(base, "workspaces", "other-project");
  fs.mkdirSync(roots.own, { recursive: true });
  fs.mkdirSync(roots.other, { recursive: true });
  // The gateway's state inside the agent's own workspace, so the protected
  // stores are refused by that rule and not merely by the workspace check.
  process.env.PLAYER_ONE_STATE_DIR = path.join(roots.own, "state");
  process.env.PLAYER_ONE_CONFIG_PATH = path.join(roots.own, "state", "1p.json");
  const g = globalThis as Record<string, unknown>;
  delete g.__serveFileStore;
  delete g.__serveFileCleanup;
});

afterEach(() => {
  for (const [name, value] of Object.entries(previous)) {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }
  fs.rmSync(base, { recursive: true, force: true });
});

describe("serve for an agent", () => {
  it("serves a file in the agent's own workspace", async () => {
    const file = write(path.join(roots.own, "reports", "q3.pdf"), "figures");

    const served = await serve(file);

    expect(served.error).toBeUndefined();
    expect(getServedFile(String(served.token))?.filePath).toBe(file);
  });

  it("refuses another project's workspace file", async () => {
    const served = await serve(write(path.join(roots.other, "secret-plan.md"), "not yours"));

    expect(served.error).toBe("outside_workspace");
  });

  it("refuses the gateway config, even inside the agent's workspace", async () => {
    const config = write(String(process.env.PLAYER_ONE_CONFIG_PATH), "{}");

    expect((await serve(config)).error).toBe("protected_path");
  });

  it("refuses a symlink in the workspace that leads out of it", async () => {
    const outside = write(path.join(base, "elsewhere", "private.txt"), "outside");
    const link = path.join(roots.own, "innocent.txt");
    fs.symlinkSync(outside, link);

    expect((await serve(link)).error).toBe("outside_workspace");
  });

  it("refuses a `..` escape and a relative path", async () => {
    write(path.join(base, "elsewhere", "private.txt"), "outside");

    expect((await serve(`${roots.own}/../../elsewhere/private.txt`)).error).toBe("outside_workspace");
    expect((await serve("reports/q3.pdf")).error).toBe("path_not_absolute");
  });

  it.each([
    ["a share member's incoming send", "shared/0123456789abcdef/incoming/fedcba9876543210/00112233aabbccdd/index.html"],
    ["the A2A transfer inbox", "inbox/ab12cd34/x.html"],
  ])("refuses %s as protected_path, whatever the path it is named by (FB-A2)", async (_label, relative) => {
    const file = write(path.join(roots.own, relative), "<script>steal()</script>");
    fs.symlinkSync(path.dirname(file), path.join(roots.own, "preview"));

    expect((await serve(file)).error).toBe("protected_path");
    expect((await serve(path.join(roots.own, "preview", path.basename(file)))).error).toBe("protected_path");
  });

  it("serves a share's own copy, which this side wrote, beside the incoming tree it refuses", async () => {
    const copy = write(path.join(roots.own, "shared", "0123456789abcdef", "x.html"), "<p>ours</p>");

    const served = await serve(copy);

    expect(served.error).toBeUndefined();
    expect(getServedFile(String(served.token))?.filePath).toBe(copy);
  });

  it("refuses a display filename with a slash, traversal, drive, control char, or empty string", async () => {
    const file = write(path.join(roots.own, "reports", "q3.pdf"), "figures");

    for (const filename of [
      "docs/q3.pdf",
      "docs\\q3.pdf",
      "../q3.pdf",
      "/tmp/q3.pdf",
      "C:\\q3.pdf",
      "..",
      ".",
      "",
      "q3\u0000.pdf",
      "q3\r\n.pdf",
    ]) {
      const served = await serve(file, { filename });
      expect(served.error, JSON.stringify(filename)).toBe("bad_filename");
      expect(served.token, JSON.stringify(filename)).toBeUndefined();
    }
  });

  it("accepts a plain display filename and keeps the default basename when omitted", async () => {
    const file = write(path.join(roots.own, "reports", "q3.pdf"), "figures");

    const renamed = await serve(file, { filename: "Q3 Summary.pdf" });
    expect(renamed.error).toBeUndefined();
    expect(renamed.filename).toBe("Q3 Summary.pdf");
    expect(renamed.url).toBe(`/__files__/${String(renamed.token)}/Q3%20Summary.pdf`);
    expect(String(renamed.url)).not.toMatch(/%2[fF]|%5[cC]/);

    const defaulted = await serve(file);
    expect(defaulted.error).toBeUndefined();
    expect(defaulted.filename).toBe("q3.pdf");
    expect(defaulted.url).toBe(`/__files__/${String(defaulted.token)}/q3.pdf`);
  });

  it("does not let an agent reach the runtime's own files through serve", async () => {
    const written = await createServeFileTool({ agentId: "writer" }).execute("call", {
      action: "write_and_serve",
      base64: Buffer.from("preview").toString("base64"),
      filename: "preview.txt",
    });
    const token = String((JSON.parse(written.content[0].text) as { token: string }).token);
    const runtimeCopy = String(getServedFile(token)?.filePath);

    expect((await serve(runtimeCopy)).error).toBe("outside_workspace");
  });
});

describe("the runtime's own serves", () => {
  it("still serve write_and_serve's copy, a WhatsApp QR image and a backup part", async () => {
    const written = await createServeFileTool({ agentId: "writer" }).execute("call", {
      action: "write_and_serve",
      base64: Buffer.from("preview").toString("base64"),
      filename: "preview.txt",
    });
    expect(JSON.parse(written.content[0].text).error).toBeUndefined();

    const qr = serveFilePath(write(path.join(base, "qr", "whatsapp-qr-1.png"), "png"), {
      contentType: "image/png",
      filename: "whatsapp-qr.png",
      ttlMinutes: 3,
      ownsFile: true,
      servedFor: "whatsapp login QR",
    });
    const part = serveFilePath(write(path.join(base, "exports", "part-1.zip"), "zip"), {
      filename: "part-1.zip",
      contentType: "application/zip",
      ttlMinutes: 24 * 60,
      maxTtlMinutes: 24 * 60,
      ownsFile: true,
      servedFor: "backup export",
    });

    expect(getServedFile(qr.token)?.filename).toBe("whatsapp-qr.png");
    expect(getServedFile(part.token)?.filename).toBe("part-1.zip");
    // A backup part may live a day; nothing an agent serves outlives the cap.
    expect(Math.round((part.expiresAt - part.createdAt) / 60_000)).toBe(24 * 60);
  });

  it("lets the runtime keep its own serve longer, never shorter, and never an agent's", async () => {
    const part = serveFilePath(write(path.join(base, "exports", "part-2.zip"), "zip"), {
      filename: "part-2.zip",
      ttlMinutes: 60,
      maxTtlMinutes: 24 * 60,
      ownsFile: true,
      servedFor: "backup export",
    });
    const later = part.expiresAt + 23 * 60 * 60_000;
    expect(extendServedFile(part.token, later)).toBe(true);
    expect(getServedFile(part.token)?.expiresAt).toBe(later);
    // Never earlier than it already is.
    expect(extendServedFile(part.token, part.createdAt)).toBe(true);
    expect(getServedFile(part.token)?.expiresAt).toBe(later);
    // An agent's serve keeps its hour, and an unknown token is refused.
    const file = write(path.join(roots.own, "mine.txt"), "mine");
    const result = await createServeFileTool({ agentId: "writer" }).execute("call", { action: "serve", path: file });
    const token = String((JSON.parse(result.content[0].text) as { token: string }).token); // secret-scan-ok: a serve link id read back from the tool
    const agentUntil = getServedFile(token)!.expiresAt;
    expect(extendServedFile(token, agentUntil + 24 * 60 * 60_000)).toBe(false);
    expect(getServedFile(token)?.expiresAt).toBe(agentUntil);
    expect(extendServedFile("0".repeat(32), later)).toBe(false);
  });

  it("caps an agent's serve at an hour whatever it asks for", async () => {
    const file = write(path.join(roots.own, "long.txt"), "long");
    const result = await createServeFileTool({ agentId: "writer" }).execute("call", {
      action: "serve",
      path: file,
      ttlMinutes: 24 * 60,
    });
    const entry = getServedFile(String((JSON.parse(result.content[0].text) as { token: string }).token));

    expect(entry && Math.round((entry.expiresAt - entry.createdAt) / 60_000)).toBe(60);
  });
});

describe("write_and_serve's file name", () => {
  async function writeAndServe(filename: string): Promise<Record<string, unknown>> {
    const result = await createServeFileTool({ agentId: "writer" }).execute("call", {
      action: "write_and_serve",
      base64: Buffer.from("planted").toString("base64"),
      filename,
    });
    return JSON.parse(result.content[0].text) as Record<string, unknown>;
  }

  it.runIf(process.platform !== "win32")(
    "refuses a name that climbs out of the serve folder, and leaves the file there untouched",
    async () => {
      const target = write(path.join(base, "elsewhere", "keep.txt"), "original");
      // Enough `..` to reach the filesystem root from any serve folder, then down to the target.
      const climb = `${"../".repeat(40)}${target.slice(1)}`;

      const written = await writeAndServe(climb);
      if (typeof written.token === "string") {
        // The serve owns what it wrote and deletes it when it ends.
        const remove = { action: "remove", token: written.token }; // secret-scan-ok: a served-file id, not a credential
        await createServeFileTool({ agentId: "writer" }).execute("call", remove);
      }

      expect(written.error).toBe("bad_filename");
      expect(fs.readFileSync(target, "utf-8")).toBe("original");
    },
  );

  it("refuses a name with a folder, a drive, a control character, or no name at all", async () => {
    for (const filename of [
      "reports/q3.pdf",
      "reports\\q3.pdf",
      "/tmp/q3.pdf",
      "C:\\q3.pdf",
      "..",
      ".",
      "q3\u0000.pdf",
      "q3\r\n.pdf",
    ]) {
      expect((await writeAndServe(filename)).error, filename).toBe("bad_filename");
    }
  });

  it("writes a plain name into the serve folder itself", async () => {
    const written = await writeAndServe("preview notes.txt");
    const entry = getServedFile(String(written.token));

    expect(written.error).toBeUndefined();
    expect(entry?.filename).toBe("preview notes.txt");
    expect(path.dirname(String(entry?.filePath))).toBe(resolveManagedPlayerOneTmpDir());
    expect(fs.readFileSync(String(entry?.filePath), "utf-8")).toBe("planted");
  });
});

describe("list and remove for an agent", () => {
  async function act(agentId: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const result = await createServeFileTool({ agentId, sessionKey: `agent:${agentId}:main` }).execute("call", params);
    return JSON.parse(result.content[0].text) as Record<string, unknown>;
  }

  async function writeAndServe(agentId: string, filename: string): Promise<string> {
    const written = await act(agentId, {
      action: "write_and_serve",
      base64: Buffer.from(filename).toString("base64"),
      filename,
    });
    return String(written.token);
  }

  function runtimeServes() {
    const qr = serveFilePath(write(path.join(base, "qr", "whatsapp-qr-1.png"), "png"), {
      contentType: "image/png",
      filename: "whatsapp-qr.png",
      ttlMinutes: 3,
      ownsFile: true,
      servedFor: "whatsapp login QR",
    });
    const part = serveFilePath(write(path.join(base, "exports", "part-1.zip"), "zip"), {
      filename: "part-1.zip",
      contentType: "application/zip",
      ttlMinutes: 24 * 60,
      maxTtlMinutes: 24 * 60,
      ownsFile: true,
      servedFor: "backup export",
    });
    return { qr: qr.token, part: part.token };
  }

  it("lists only the calling agent's own serves, never another agent's or the runtime's", async () => {
    const { qr, part } = runtimeServes();
    const mine = await writeAndServe("writer", "mine.txt");
    const theirs = await writeAndServe("reader", "theirs.txt");
    const ownFile = write(path.join(roots.own, "shared.pdf"), "figures");
    const served = await act("writer", { action: "serve", path: ownFile });

    const listed = (await act("writer", { action: "list" })).files as Array<{ token: string }>;
    const tokens = listed.map((file) => file.token).toSorted(); // secret-scan-ok: served-file ids, not credentials

    expect(tokens).toEqual([mine, String(served.token)].toSorted());
    expect(tokens).not.toContain(qr);
    expect(tokens).not.toContain(part);
    expect(tokens).not.toContain(theirs);
    expect(((await act("reader", { action: "list" })).files as Array<{ token: string }>).map((f) => f.token)).toEqual([
      theirs,
    ]);
  });

  it("removes only the calling agent's own serves", async () => {
    const { qr, part } = runtimeServes();
    const mine = await writeAndServe("writer", "mine.txt");
    const theirs = await writeAndServe("reader", "theirs.txt");

    expect(await act("writer", { action: "remove", token: qr })).toEqual({ removed: false });
    expect(await act("writer", { action: "remove", token: part })).toEqual({ removed: false });
    expect(await act("writer", { action: "remove", token: theirs })).toEqual({ removed: false });
    expect(getServedFile(qr)).toBeDefined();
    expect(getServedFile(part)).toBeDefined();
    expect(getServedFile(theirs)).toBeDefined();

    expect(await act("writer", { action: "remove", token: mine })).toEqual({ removed: true });
    expect(getServedFile(mine)).toBeUndefined();
  });

  it("gives a caller with no agent id nothing to list or remove", async () => {
    const mine = await writeAndServe("writer", "mine.txt");
    const anonymous = createServeFileTool({});

    const listed = JSON.parse((await anonymous.execute("call", { action: "list" })).content[0].text);
    const removed = JSON.parse((await anonymous.execute("call", { action: "remove", token: mine })).content[0].text);

    expect(listed).toEqual({ files: [] });
    expect(removed).toEqual({ removed: false });
    expect(getServedFile(mine)).toBeDefined();
  });
});
