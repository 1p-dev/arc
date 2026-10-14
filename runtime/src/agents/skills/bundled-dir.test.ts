import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { captureEnv } from "../../test-utils/env.js";
import { writeSkill } from "../skills.e2e-test-helpers.js";
import { resolveBundledSkillsDir } from "./bundled-dir.js";

describe("resolveBundledSkillsDir", () => {
  let envSnapshot: ReturnType<typeof captureEnv>;

  beforeEach(() => {
    envSnapshot = captureEnv(["PLAYER_ONE_BUNDLED_SKILLS_DIR"]);
  });

  afterEach(() => {
    envSnapshot.restore();
  });

  it("returns PLAYER_ONE_BUNDLED_SKILLS_DIR override when set", async () => {
    const overrideDir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-bundled-override-"));
    process.env.PLAYER_ONE_BUNDLED_SKILLS_DIR = ` ${overrideDir} `;
    expect(resolveBundledSkillsDir()).toBe(overrideDir);
  });

  it("resolves bundled skills from the assets layout with no env var set", async () => {
    // What every build actually ships since ruling R4: `<package root>/assets/
    // skills`, beside `dist/`. The resolver had no rung for it, so on the image
    // it tried `/app/skills` and then walked up from `/app/dist/...` finding
    // nothing, returned undefined, and logged "Bundled skills directory could
    // not be resolved" once per boot while `/app/assets/skills` sat beside the
    // code (#751). A source checkout misses the same way, which is why no dev
    // box ever saw it.
    delete process.env.PLAYER_ONE_BUNDLED_SKILLS_DIR;

    const root = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-bundled-assets-"));
    await fs.writeFile(path.join(root, "package.json"), JSON.stringify({ name: "player-one" }));
    await writeSkill({
      dir: path.join(root, "assets", "skills", "peekaboo"),
      name: "peekaboo",
      description: "peekaboo",
    });

    const distDir = path.join(root, "dist");
    await fs.mkdir(distDir, { recursive: true });
    const argv1 = path.join(distDir, "index.js");
    await fs.writeFile(argv1, "// stub", "utf-8");
    const execPath = path.join(root, "bin", "node");
    await fs.mkdir(path.dirname(execPath), { recursive: true });

    const resolved = resolveBundledSkillsDir({
      argv1,
      moduleUrl: pathToFileURL(path.join(distDir, "skills.js")).href,
      cwd: distDir,
      execPath,
    });

    expect(resolved).toBe(path.join(root, "assets", "skills"));
  });

  it("still returns undefined when the install genuinely has no skills tree", async () => {
    // The boot warning has to keep firing on a broken install. A rung that
    // answered with a path it had not checked would silence the one signal
    // that a build shipped without its content.
    delete process.env.PLAYER_ONE_BUNDLED_SKILLS_DIR;

    const root = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-bundled-empty-"));
    await fs.writeFile(path.join(root, "package.json"), JSON.stringify({ name: "player-one" }));
    const distDir = path.join(root, "dist");
    await fs.mkdir(distDir, { recursive: true });
    const argv1 = path.join(distDir, "index.js");
    await fs.writeFile(argv1, "// stub", "utf-8");
    const execPath = path.join(root, "bin", "node");
    await fs.mkdir(path.dirname(execPath), { recursive: true });

    expect(
      resolveBundledSkillsDir({
        argv1,
        moduleUrl: pathToFileURL(path.join(distDir, "skills.js")).href,
        cwd: distDir,
        execPath,
      }),
    ).toBeUndefined();
  });

  it("resolves bundled skills under a flattened dist layout", async () => {
    delete process.env.PLAYER_ONE_BUNDLED_SKILLS_DIR;

    const root = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-bundled-"));
    await fs.writeFile(path.join(root, "package.json"), JSON.stringify({ name: "player-one" }));

    await writeSkill({
      dir: path.join(root, "skills", "peekaboo"),
      name: "peekaboo",
      description: "peekaboo",
    });

    const distDir = path.join(root, "dist");
    await fs.mkdir(distDir, { recursive: true });
    const argv1 = path.join(distDir, "index.js");
    await fs.writeFile(argv1, "// stub", "utf-8");

    const moduleUrl = pathToFileURL(path.join(distDir, "skills.js")).href;
    const execPath = path.join(root, "bin", "node");
    await fs.mkdir(path.dirname(execPath), { recursive: true });

    const resolved = resolveBundledSkillsDir({
      argv1,
      moduleUrl,
      cwd: distDir,
      execPath,
    });

    expect(resolved).toBe(path.join(root, "skills"));
  });
});
