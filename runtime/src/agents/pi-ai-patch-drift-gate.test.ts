import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  CODEX_SESSION_HEADER_PATCH,
  NULLABLE_ARGUMENTS_PATCH,
  PI_AI_POSTINSTALL_PATCHES,
  type PiAiPostinstallPatch,
} from "./pi-ai-patch-state.test-support.js";

/**
 * The patch script resolves its targets from `join(__dirname, "..")`, so a copy
 * of it inside a throwaway tree patches that tree's `node_modules` and nothing
 * else. That keeps the gate testable without an env seam and without ever
 * touching the real install.
 *
 * Its patches, files and sentinels come from the script itself through the
 * check:pi-patch-pins reader (pi-ai-patch-state.test-support.ts), so this
 * suite restates none of them and follows the script as patches come and go.
 */
const runtimePackageRoot = fileURLToPath(new URL("../..", import.meta.url));
const { writer, installRoots, patches } = PI_AI_POSTINSTALL_PATCHES;
const scriptSource = fs.readFileSync(path.join(runtimePackageRoot, writer), "utf8");
const [primaryRoot] = installRoots;

const created: string[] = [];

function makeTree(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ai-patch-gate-"));
  created.push(root);
  fs.mkdirSync(path.join(root, path.dirname(writer)), { recursive: true });
  fs.writeFileSync(path.join(root, writer), scriptSource);
  for (const [relativePath, contents] of Object.entries(files)) {
    const full = path.join(root, relativePath);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, contents);
  }
  return root;
}

function runGate(root: string, env: NodeJS.ProcessEnv = {}): { status: number; output: string } {
  // The bypass path reports through console.warn, so both streams matter.
  const result = spawnSync(process.execPath, [path.join(root, writer)], {
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
  return { status: result.status ?? 1, output: `${result.stdout ?? ""}${result.stderr ?? ""}` };
}

const installed = (file: string) => path.join(primaryRoot, file);

/** Every sentinel already present: the shape of a correctly patched install. */
const sentinels: Record<string, string> = {};
for (const patch of patches) {
  const existing = sentinels[installed(patch.file)];
  if (!existing?.split("\n").includes(patch.sentinel)) {
    sentinels[installed(patch.file)] = existing ? `${existing}\n${patch.sentinel}` : patch.sentinel;
  }
}

/** A patch that is alone in its file and in no group, so its file speaks for it alone. */
const lonePatch: PiAiPostinstallPatch = (() => {
  const lone = patches.find(
    (patch) => !patch.group && patches.filter((other) => other.file === patch.file).length === 1,
  );
  if (!lone) {
    throw new Error("the writer declares no ungrouped patch alone in its file");
  }
  return lone;
})();

afterEach(() => {
  for (const root of created.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

describe("pi-ai patch drift gate", () => {
  it("passes when every patch is already applied", () => {
    const result = runGate(makeTree(sentinels));
    expect(result.output).toContain(`all ${new Set(patches.map((patch) => patch.label)).size} patches verified`);
    expect(result.status).toBe(0);
  });

  it("fails the install when a patch target has vanished", () => {
    const withoutTarget = { ...sentinels };
    delete withoutTarget[installed(lonePatch.file)];

    const result = runGate(makeTree(withoutTarget));
    expect(result.status).toBe(1);
    expect(result.output).toContain(`${lonePatch.label}: no-target`);
  });

  it("fails the install when a patch matches nothing", () => {
    const drifted = { ...sentinels, [installed(lonePatch.file)]: "// upstream rewrote this module\n" };

    const result = runGate(makeTree(drifted));
    expect(result.status).toBe(1);
    expect(result.output).toContain(`${lonePatch.label}: all-missing`);
  });

  it("lands the Codex session header patch on pi's own adapter (#849)", () => {
    // The real file, pristine in a lane worktree and already patched after an
    // install: either way the patched lines must be there when the gate is done.
    const target = installed(CODEX_SESSION_HEADER_PATCH.file);
    const root = makeTree({
      ...sentinels,
      [target]: fs.readFileSync(path.join(runtimePackageRoot, target), "utf8"),
    });

    const result = runGate(root);
    expect(result.status).toBe(0);
    const label = CODEX_SESSION_HEADER_PATCH.label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    expect(result.output).toMatch(new RegExp(`${label}: (applied|already patched)`));
    const patched = fs.readFileSync(path.join(root, target), "utf8");
    expect(patched).toContain('headers.set("session-id", cacheSessionId || requestId);');
    expect(patched).toContain('headers.set("session-id", cacheSessionId || sessionId);');
    expect(patched).toContain('headers.set("thread-id", requestId);');
    expect(patched).toContain(
      "buildWebSocketHeaders(model.headers, options?.headers, accountId, apiKey, websocketRequestId, cacheSessionHeader)",
    );
  });

  it("lands the nullable tool arguments patch on pi's own validation", () => {
    // The real file, as above: pristine or already patched, the patched lines must be there afterwards.
    const target = installed(NULLABLE_ARGUMENTS_PATCH.file);
    const root = makeTree({
      ...sentinels,
      [target]: fs.readFileSync(path.join(runtimePackageRoot, target), "utf8"),
    });

    const result = runGate(root);
    expect(result.status).toBe(0);
    expect(result.output).toMatch(new RegExp(`${NULLABLE_ARGUMENTS_PATCH.label}: (applied|already patched)`));
    const patched = fs.readFileSync(path.join(root, target), "utf8");
    expect(patched).toContain("return compiledCheck(value);");
    expect(patched).toContain("return Value.Check(schema, value);");
  });

  it("treats a group's alternatives as one requirement", () => {
    // Members share a sentinel, so one satisfied member is the whole group.
    const groups = new Set(patches.flatMap((patch) => (patch.group ? [patch.group] : [])));
    expect(groups.size).toBeGreaterThan(0);
    const result = runGate(makeTree(sentinels));
    for (const group of groups) {
      expect(result.output).not.toContain(`${group}: no alternative landed`);
    }
    expect(result.status).toBe(0);
  });

  it("lets a deliberate pi upgrade bypass the gate", () => {
    const drifted = { ...sentinels, [installed(lonePatch.file)]: "// upstream rewrote this module\n" };

    const result = runGate(makeTree(drifted), { PLAYER_ONE_PI_PATCH_ALLOW_DRIFT: "1" });
    expect(result.status).toBe(0);
    expect(result.output).toContain("continuing anyway");
  });
});
