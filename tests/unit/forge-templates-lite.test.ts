/**
 * Unit tests for the lite (avatar-free) template path that backs the
 * forge_templates search provider:
 *
 *   - listTemplatesLite() projection off _gallery-index.json (heavy fields
 *     dropped, rich fields kept, path+mtime cache invalidation)
 *   - searchForgeTemplates() strict vs relaxed over the lite entries
 *   - renderTemplateSection() -- the full per-template markdown block that
 *     context_search's verbose mode returns (the retired CATALOGUE.md
 *     per-entry shape)
 *   - listForgeTemplatesByCategory() -- the verbose zero-hit fallback data
 *
 * Uses AGENCY_BUNDLED_TEMPLATES_DIR to point the registry at a synthetic
 * index in a temp dir. Ids are prefixed "zz-lite-" so hits are ours even if
 * the machine running the tests has real user templates in ~/.openclaw.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "fs/promises";
import * as path from "path";
import * as os from "os";
import {
  listTemplatesLite,
  type ForgeTemplateLite,
} from "../../plugin/src/template-registry.js";
import {
  searchForgeTemplates,
  renderTemplateSection,
  listForgeTemplatesByCategory,
} from "../../plugin/src/forge-templates.js";

const AVATAR = `data:image/webp;base64,${"A".repeat(2000)}`;

function indexEntry(overrides: Record<string, unknown>) {
  return {
    id: "zz-lite-template",
    name: "Zed",
    title: "Lite Test Agent",
    domain: "zz-testing",
    description: "A synthetic template for lite-path tests.",
    emoji: "🧪",
    category: "ZZ Testing",
    source: "bundled",
    format: "pack",
    sandbox: false,
    avatarDataUrl: AVATAR,
    searchText: "zz lite template synthetic testing",
    ...overrides,
  };
}

let tmpDir: string;
let prevEnv: string | undefined;

async function writeIndex(entries: unknown[]): Promise<void> {
  const packsDir = path.join(tmpDir, "packs");
  await fs.mkdir(packsDir, { recursive: true });
  const indexPath = path.join(packsDir, "_gallery-index.json");
  await fs.writeFile(indexPath, JSON.stringify(entries, null, 1), "utf8");
  // Force a distinct mtime so the path+mtime lite cache must re-read.
  const t = new Date(Date.now() + Math.floor(Math.random() * 1000) + 1000);
  await fs.utimes(indexPath, t, t);
}

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "lite-index-test-"));
  prevEnv = process.env.AGENCY_BUNDLED_TEMPLATES_DIR;
  process.env.AGENCY_BUNDLED_TEMPLATES_DIR = tmpDir;
});

afterEach(async () => {
  if (prevEnv === undefined) delete process.env.AGENCY_BUNDLED_TEMPLATES_DIR;
  else process.env.AGENCY_BUNDLED_TEMPLATES_DIR = prevEnv;
  await fs.rm(tmpDir, { recursive: true, force: true });
});

describe("listTemplatesLite", () => {
  it("projects entries without avatarDataUrl / searchText, keeping rich fields", async () => {
    await writeIndex([
      indexEntry({
        strengths: "Very testable.",
        capabilities: ["run lite tests"],
        antiPatterns: ["skipping tests"],
        channel: "web",
        skills: { forceLoaded: ["zz-core"], hinted: [], meta: { "zz-core": { name: "ZZ Core" } } },
        knowledgePaths: ["KNOWLEDGE/notes.md"],
      }),
    ]);

    const all = await listTemplatesLite();
    const t = all.find((x) => x.id === "zz-lite-template");
    expect(t).toBeDefined();
    expect(t).not.toHaveProperty("avatarDataUrl");
    expect(t).not.toHaveProperty("searchText");
    expect(t!.strengths).toBe("Very testable.");
    expect(t!.capabilities).toEqual(["run lite tests"]);
    expect(t!.antiPatterns).toEqual(["skipping tests"]);
    expect(t!.channel).toBe("web");
    expect(t!.skills?.forceLoaded).toEqual(["zz-core"]);
    expect(t!.knowledgePaths).toEqual(["KNOWLEDGE/notes.md"]);
  });

  it("re-reads when the index file changes (path+mtime cache invalidation)", async () => {
    await writeIndex([indexEntry({})]);
    const first = await listTemplatesLite();
    expect(first.some((x) => x.id === "zz-lite-template")).toBe(true);
    expect(first.some((x) => x.id === "zz-lite-second")).toBe(false);

    await writeIndex([indexEntry({}), indexEntry({ id: "zz-lite-second", name: "Zoe" })]);
    const second = await listTemplatesLite();
    expect(second.some((x) => x.id === "zz-lite-second")).toBe(true);
  });
});

describe("searchForgeTemplates over the lite index", () => {
  it("strict drops secondary-only hits; relaxed surfaces them", async () => {
    await writeIndex([
      indexEntry({
        capabilities: ["zzquantumflux basket weaving"],
      }),
    ]);

    // "zzquantumflux" only hits capabilities (weight 2) -- below the
    // strict primary-field gate.
    const strict = await searchForgeTemplates("zzquantumflux", 10);
    expect(strict.filter((r) => r.template.id === "zz-lite-template")).toHaveLength(0);

    const relaxed = await searchForgeTemplates("zzquantumflux", 10, { relaxed: true });
    const hit = relaxed.find((r) => r.template.id === "zz-lite-template");
    expect(hit).toBeDefined();
    expect(hit!.score).toBeGreaterThan(0);
  });

  it("matches primary fields identically in both modes", async () => {
    await writeIndex([indexEntry({})]);
    const strict = await searchForgeTemplates("zz-lite-template", 10);
    const relaxed = await searchForgeTemplates("zz-lite-template", 10, { relaxed: true });
    expect(strict.find((r) => r.template.id === "zz-lite-template")?.score).toBe(
      relaxed.find((r) => r.template.id === "zz-lite-template")?.score,
    );
  });
});

describe("renderTemplateSection", () => {
  it("renders the full catalogue section shape", () => {
    const t: ForgeTemplateLite = {
      id: "zz-render",
      name: "Rena",
      title: "Render Tester",
      domain: "rendering",
      description: "Renders sections.\nAcross lines.",
      emoji: "🎨",
      category: "ZZ Testing",
      source: "bundled",
      strengths: "Pixel perfect.",
      capabilities: ["render markdown", "trim whitespace"],
      antiPatterns: ["untested output"],
      sandbox: true,
      channel: "web",
      skills: {
        forceLoaded: ["zz-render-core"],
        hinted: ["zz-render-branch"],
        meta: {
          "zz-render-core": { name: "Render Core", description: "Core rendering method." },
        },
      },
      knowledgePaths: ["KNOWLEDGE/render-guide.md"],
    };

    const md = renderTemplateSection(t);
    expect(md).toContain("### `zz-render` -- 🎨 Rena, Render Tester");
    expect(md).toContain(
      "**Domain:** rendering  |  **Customer-facing:** yes  |  **Channel:** web",
    );
    // Multi-line description collapses to one line.
    expect(md).toContain("Renders sections. Across lines.");
    expect(md).toContain("**Strengths:** Pixel perfect.");
    expect(md).toContain("- render markdown");
    expect(md).toContain("**Will not:** untested output");
    expect(md).toContain(
      "- Core: `zz-render-core` (Render Core: Core rendering method.)",
    );
    expect(md).toContain("- Available: `zz-render-branch`");
    expect(md).toContain("**Bundled knowledge:** render-guide.md");
  });

  it("marks user templates and tolerates missing optional fields", () => {
    const t: ForgeTemplateLite = {
      id: "zz-user-minimal",
      name: "Uma",
      title: "User Minimal",
      domain: "general",
      description: "",
      emoji: "",
      category: "custom",
      source: "user",
    };
    const md = renderTemplateSection(t);
    expect(md).toContain("### `zz-user-minimal` -- Uma, User Minimal");
    expect(md).toContain("**Source:** user template");
    expect(md).not.toContain("**Capabilities:**");
    expect(md).not.toContain("**Skills:**");
    expect(md).not.toContain("**Bundled knowledge:**");
  });
});

describe("listForgeTemplatesByCategory", () => {
  it("groups templates by category", async () => {
    await writeIndex([
      indexEntry({}),
      indexEntry({ id: "zz-lite-other", name: "Zia", category: "ZZ Other" }),
    ]);
    const byCategory = await listForgeTemplatesByCategory();
    expect(byCategory.get("ZZ Testing")?.some((t) => t.id === "zz-lite-template")).toBe(true);
    expect(byCategory.get("ZZ Other")?.some((t) => t.id === "zz-lite-other")).toBe(true);
  });
});
