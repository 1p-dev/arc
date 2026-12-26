import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  applyUnifiedFilePatch,
  PI_CODING_AGENT_PATCH_PATH,
  PI_CODING_AGENT_PATCH_TARGETS,
} from "../../scripts/apply-pi-coding-agent-patch.mjs";

const RUNTIME_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const PI_ROOT = path.join(RUNTIME_ROOT, "node_modules", "@earendil-works", "pi-coding-agent");

type SessionManagerModule = typeof import("@earendil-works/pi-coding-agent/core/session-manager");

async function loadPatchedSessionManager(tempRoot: string): Promise<SessionManagerModule> {
  const target = PI_CODING_AGENT_PATCH_TARGETS.find((entry) => entry.relativePath === "dist/core/session-manager.js");
  expect(target).toBeDefined();
  const installedPath = path.join(PI_ROOT, "dist", "core", "session-manager.js");
  const installedText = fs.readFileSync(installedPath, "utf8");
  const installedSha = createHash("sha256").update(installedText).digest("hex");

  if (installedSha === target?.patchedSha256) {
    return await import("@earendil-works/pi-coding-agent/core/session-manager");
  }

  const patchText = fs.readFileSync(path.join(RUNTIME_ROOT, PI_CODING_AGENT_PATCH_PATH), "utf8");
  const patchedText = applyUnifiedFilePatch(installedText, patchText, "dist/core/session-manager.js");
  expect(createHash("sha256").update(patchedText).digest("hex")).toBe(target?.patchedSha256);

  const stagePkg = path.join(tempRoot, "node_modules", "@earendil-works", "pi-coding-agent");
  const stageDistCore = path.join(stagePkg, "dist", "core");
  fs.mkdirSync(stageDistCore, { recursive: true });
  fs.symlinkSync(path.join(PI_ROOT, "package.json"), path.join(stagePkg, "package.json"));
  for (const entry of fs.readdirSync(path.join(PI_ROOT, "dist"))) {
    if (entry === "core") {
      continue;
    }
    fs.symlinkSync(path.join(PI_ROOT, "dist", entry), path.join(stagePkg, "dist", entry));
  }
  for (const entry of fs.readdirSync(path.join(PI_ROOT, "dist", "core"))) {
    if (entry === "session-manager.js") {
      continue;
    }
    fs.symlinkSync(path.join(PI_ROOT, "dist", "core", entry), path.join(stageDistCore, entry));
  }
  // Link @earendil-works/pi-ai so bare specifier resolution works from the staged package.
  fs.symlinkSync(
    path.join(RUNTIME_ROOT, "node_modules", "@earendil-works", "pi-ai"),
    path.join(tempRoot, "node_modules", "@earendil-works", "pi-ai"),
  );

  const patchedFile = path.join(stageDistCore, "session-manager.js");
  fs.writeFileSync(patchedFile, patchedText, "utf8");
  return (await import(pathToFileURL(patchedFile).href)) as SessionManagerModule;
}

describe("SessionManager transcript file open flags", () => {
  let root = "";

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "session-manager-nofollow-"));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("writes regular session files and refuses symbolic links swapped in before append or rewrite", async () => {
    const mod = await loadPatchedSessionManager(root);
    const sessionsDir = path.join(root, "sessions");
    fs.mkdirSync(sessionsDir, { recursive: true });
    const sessionFile = path.join(sessionsDir, "chat.jsonl");
    const targetFile = path.join(root, "target.json");
    fs.writeFileSync(targetFile, '{"keep":true}\n', "utf8");

    const header = {
      type: "session",
      version: mod.CURRENT_SESSION_VERSION,
      id: "sess-1",
      timestamp: "2026-12-24T00:00:00.000Z",
      cwd: root,
    };
    fs.writeFileSync(sessionFile, `${JSON.stringify(header)}\n`, "utf8");

    const sm = mod.SessionManager.open(sessionFile, sessionsDir);
    sm.appendMessage({
      role: "assistant",
      content: [{ type: "text", text: "first reply" }],
      timestamp: Date.now(),
    } as never);
    expect(fs.readFileSync(sessionFile, "utf8")).toContain("first reply");

    // Replace the session file with a symbolic link after SessionManager.open.
    fs.unlinkSync(sessionFile);
    fs.symlinkSync(targetFile, sessionFile);

    expect(() =>
      sm.appendMessage({
        role: "assistant",
        content: [{ type: "text", text: "after swap" }],
        timestamp: Date.now(),
      } as never),
    ).toThrow(/ELOOP|symbolic link/i);
    expect(fs.readFileSync(targetFile, "utf8")).toBe('{"keep":true}\n');

    expect(() => (sm as unknown as { _rewriteFile: () => void })._rewriteFile()).toThrow(/ELOOP|symbolic link/i);
    expect(fs.readFileSync(targetFile, "utf8")).toBe('{"keep":true}\n');

    expect(() => mod.loadEntriesFromFile(sessionFile)).toThrow(/ELOOP|symbolic link/i);
  });
});
