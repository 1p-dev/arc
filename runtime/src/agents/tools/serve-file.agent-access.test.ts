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

import { createServeFileTool, getServedFile, serveFilePath } from "./serve-file.js";

let base: string;
const previous = { EASY_STATE_DIR: process.env.EASY_STATE_DIR, EASY_CONFIG_PATH: process.env.EASY_CONFIG_PATH };

async function serve(pathArg: string): Promise<Record<string, unknown>> {
  const result = await createServeFileTool({ agentId: "writer", sessionKey: "agent:writer:main" }).execute("call", {
    action: "serve",
    path: pathArg,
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
  process.env.EASY_STATE_DIR = path.join(roots.own, "state");
  process.env.EASY_CONFIG_PATH = path.join(roots.own, "state", "openclaw.json");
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
    const config = write(String(process.env.EASY_CONFIG_PATH), "{}");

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
