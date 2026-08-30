/**
 * Plugin-migration chunk 22 series 3: real coverage for `forge_pack_open`
 * before it moves (it arrived with none). Read-only opener for bundled PEK
 * packs: resolves the pack through the same `materialisePack({bundled})` seam
 * the forge uses (doubled at its gateway owner, `agents/forge/pack-source.ts`,
 * so the double bites on both sides of the move) and reports the on-disk
 * manifest an agent distils from.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const packs = vi.hoisted(() => ({
  calls: [] as unknown[],
  skillsDir: null as string | null,
}));

vi.mock("../../easyclaw/src/agents/forge/pack-source.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../easyclaw/src/agents/forge/pack-source.js")>()),
  materialisePack: async (spec: unknown) => {
    packs.calls.push(structuredClone(spec));
    return packs.skillsDir;
  },
}));

import { createForgePackOpenTool } from "../../easyclaw/src/agents/tools/forge-pack-open.js";

let dir: string;

function payload(result: { content: Array<{ type: string; text: string }> }): any {
  return JSON.parse(result.content[0]!.text);
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "lane22-pack-"));
  packs.calls = [];
  packs.skillsDir = null;
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("forge_pack_open", () => {
  it("keeps its surface and requires a packId", async () => {
    const t = createForgePackOpenTool();
    expect(t.name).toBe("forge_pack_open");
    expect(t.label).toBe("Open Pack (read)");
    const out = payload(await t.execute("t", {}));
    expect(out).toMatchObject({ ok: false, error: "missing_packId" });
    expect(packs.calls).toEqual([]);
  });

  it("an unknown bundled pack is pack_not_found, asked for as {kind: bundled}", async () => {
    const out = payload(await createForgePackOpenTool().execute("t", { packId: "ghost" }));
    expect(out).toMatchObject({ ok: false, error: "pack_not_found" });
    expect(packs.calls).toEqual([{ kind: "bundled", id: "ghost" }]);
  });

  it("a materialised dir without template.yaml is still pack_not_found", async () => {
    packs.skillsDir = path.join(dir, "skills");
    fs.mkdirSync(packs.skillsDir, { recursive: true });
    const out = payload(await createForgePackOpenTool().execute("t", { packId: "thin" }));
    expect(out).toMatchObject({ ok: false, error: "pack_not_found" });
    expect(out.message).toContain("template.yaml");
  });

  it("reports the manifest: dir, ROLE body, slugs with frontmatter descriptions, welcome-pek presence", async () => {
    packs.skillsDir = path.join(dir, "skills");
    fs.mkdirSync(path.join(packs.skillsDir, "greeting"), { recursive: true });
    fs.mkdirSync(path.join(packs.skillsDir, "escalation"), { recursive: true });
    fs.writeFileSync(path.join(dir, "template.yaml"), "name: demo\n");
    fs.writeFileSync(path.join(dir, "ROLE.md"), "  # The Role\nBe helpful.\n");
    fs.writeFileSync(path.join(dir, "welcome-pek.md"), "welcome\n");
    fs.writeFileSync(
      path.join(packs.skillsDir, "greeting", "SKILL.md"),
      '---\ndescription: "Greets warmly"\n---\n# Greeting\n',
    );
    // escalation has no SKILL.md: the slug still lists, with an empty description.

    const out = payload(await createForgePackOpenTool().execute("t", { packId: " demo " }));
    expect(out).toMatchObject({
      ok: true,
      packId: "demo",
      dir,
      skillsDir: packs.skillsDir,
      role: "# The Role\nBe helpful.",
      welcomePek: true,
    });
    expect(out.skills.toSorted((a: any, b: any) => a.slug.localeCompare(b.slug))).toEqual([
      { slug: "escalation", description: "" },
      { slug: "greeting", description: "Greets warmly" },
    ]);
    expect(out.message).toContain("2 skill(s)");
    expect(out.message).toContain("has welcome-pek");
  });

  it("a pack with no skills dir and no extras still opens", async () => {
    packs.skillsDir = path.join(dir, "absent-skills");
    fs.writeFileSync(path.join(dir, "template.yaml"), "name: bare\n");
    const out = payload(await createForgePackOpenTool().execute("t", { packId: "bare" }));
    expect(out).toMatchObject({ ok: true, role: "", skills: [], welcomePek: false });
  });
});
