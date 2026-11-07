import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// The 3D skills (operator, 2026-10-27): `3d-models` for what the preview draws, its child `3d-editing` for making and
// changing models (three.js with Node by default), and `blender` for the person's own Blender through Sidekick and
// Blender's Python. Each is reachable from the router map (`common-router`, moved out of the base prompt on
// 2026-11-07), and the facts checked on the instances stay in them.

const root = join(import.meta.dirname, "../..");
const read = (path: string) => readFileSync(join(root, path), "utf8");
const models = read("runtime/assets/skills/3d-models/SKILL.md");
const editing = read("runtime/assets/skill-data/3d-editing/SKILL.md");
const blender = read("runtime/assets/skills/blender/SKILL.md");
const router = read("runtime/assets/skills/common-router/SKILL.md");

describe("the 3D skills", () => {
  it("are where search and loading find them: two searchable, the editing child under 3d-models", () => {
    expect(existsSync(join(root, "runtime/assets/skills/3d-editing/SKILL.md"))).toBe(false);
    expect(editing).toMatch(/^parent: 3d-models$/m);
    expect(models).toMatch(/^name: 3d-models$/m);
    expect(blender).toMatch(/^name: blender$/m);
  });

  it("are all named in one line of the router map, and 3d-models points at the other two", () => {
    const line = router.split("\n").find((l) => l.includes("`3d-models`")) ?? "";
    for (const name of ["`3d-models`", "`3d-editing`", "`blender`"]) expect(line, name).toContain(name);
    expect(line.length).toBeLessThan(260);
    expect(models).toContain("`3d-editing`");
    expect(models).toContain("`blender`");
  });

  it("name every format the viewer draws (ui/src/lib/model-formats.ts)", () => {
    const table = read("ui/src/lib/model-formats.ts");
    const extensions = [...table.matchAll(/^\s+"?([a-z0-9]+)"?: "model\//gm)].map((m) => m[1]);
    expect(extensions.length).toBeGreaterThan(15);
    const drawn = models.slice(models.indexOf("**Drawn in 3D:**"), models.indexOf("**Not drawn:**")).toLowerCase();
    for (const ext of extensions) expect(drawn, ext).toContain(ext === "dae" ? "dae" : ext);
  });

  it("keep what was checked on the instances (2026-10-27): the install lines and Node's missing FileReader", () => {
    expect(editing).toContain("npm install three three-bvh-csg");
    expect(editing).toContain("globalThis.FileReader ??=");
    expect(editing).toContain("pip3 install trimesh scipy");
    expect(editing).toContain("pip3 install build123d");
  });

  it("drive Blender with its Python, not its window, as the tested session found (2026-10-27)", () => {
    expect(blender).toContain('`exec` with `host: "node"`');
    expect(blender).toContain("never with clicks or keys");
    expect(blender).toContain("& $blender -b --factory-startup --python $script");
    // The open window goes through the Blender Lab add-on's bridge, spoken to directly: no MCP server or AI client.
    expect(blender).toContain("localhost:9876");
    expect(blender).toContain('{"type":"execute","strict_json":true,"code":"<python>"}');
    expect(blender).toContain("No MCP server or AI client is involved.");
    // Renders run detached and the turn yields; the bridge never renders.
    expect(blender).toContain("-RedirectStandardOutput $log");
    expect(blender).toContain("Renders never go through the bridge.");
  });
});
