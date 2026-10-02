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

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "fs/promises";
import * as path from "path";
import * as os from "os";
import {
  listTemplatesLite,
  type ForgeTemplateLite,
} from "../../runtime/src/agents/template-registry.js";
import {
  searchForgeTemplates,
  renderTemplateSection,
  listForgeTemplatesByCategory,
} from "../../runtime/src/agents/forge/template-search.js";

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

  it("logs the search by its size and result, never the words of the brief", async () => {
    // The query is the agent's context_search brief, which carries words of the
    // user's message; on mai it reached the gateway log as `query="..."`.
    await writeIndex([indexEntry({})]);
    const SENTINEL = "zzsentinelword";
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    let lines: string[];
    try {
      await searchForgeTemplates(`zz-lite-template for ${SENTINEL} please`, 10);
      lines = log.mock.calls.map((call) => call.map(String).join(" ")).filter((line) => line.includes("[forge-templates]"));
    } finally {
      log.mockRestore();
    }
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/tokens=3 templates=1 scored=\d+ returned=\d+ top=\S+/);
    expect(lines[0]).toContain(`queryLen=${`zz-lite-template for ${SENTINEL} please`.length}`);
    expect(lines[0]).not.toContain(SENTINEL);
    expect(lines[0]).not.toContain("please");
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

describe("searchKeywords + idf over the lite index", () => {
  it("projects searchKeywords into the lite shape and matches via alias", async () => {
    await writeIndex([
      indexEntry({ searchKeywords: ["zzgetaway", "zzairfare deals"] }),
    ]);
    const all = await listTemplatesLite();
    expect(all.find((x) => x.id === "zz-lite-template")?.searchKeywords).toEqual([
      "zzgetaway",
      "zzairfare deals",
    ]);
    // Alias-only hit qualifies even in strict mode (weight 4 >= primary gate).
    const hits = await searchForgeTemplates("zzgetaway", 10);
    expect(hits.find((r) => r.template.id === "zz-lite-template")?.score).toBe(4);
  });

  it("idf downweights corpus-common tokens so rare-token matches outrank them", async () => {
    // "zzalpha" appears in 9 descriptions (common); "zzbeta" in exactly 1 (rare).
    const padders = Array.from({ length: 8 }, (_, i) =>
      indexEntry({
        id: `zz-pad-${i}`,
        name: `Pad${i}`,
        description: `A padder that mentions zzalpha in passing.`,
      }),
    );
    await writeIndex([
      ...padders,
      indexEntry({ id: "zz-common", name: "Comm", description: "All about zzalpha work." }),
      indexEntry({ id: "zz-rare", name: "Rare", description: "All about zzbeta work." }),
    ]);

    const hits = await searchForgeTemplates("zzalpha zzbeta", 20);
    const common = hits.find((r) => r.template.id === "zz-common");
    const rare = hits.find((r) => r.template.id === "zz-rare");
    expect(rare).toBeDefined();
    expect(common).toBeDefined();
    // Same field weight (description), same coverage -- only idf separates them.
    expect(rare!.score).toBeGreaterThan(common!.score);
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

describe("listTemplatesLite torn-read resilience", () => {
  it("serves the last-good projection and does not throw when the index is corrupt", async () => {
    await writeIndex([indexEntry({})]);
    const first = await listTemplatesLite();
    expect(first.some((x) => x.id === "zz-lite-template")).toBe(true);

    // Simulate a torn write: valid-stat but unparseable content, new mtime so
    // the cache can't short-circuit. Must NOT throw, and must serve last-good.
    const indexPath = path.join(tmpDir, "packs", "_gallery-index.json");
    await fs.writeFile(indexPath, "{ this is not json", "utf8");
    const t = new Date(Date.now() + 5000);
    await fs.utimes(indexPath, t, t);

    const second = await listTemplatesLite();
    expect(second.some((x) => x.id === "zz-lite-template")).toBe(true); // last-good, no crash
  });
});

describe("lite user-pack scan (avatar-free, knowledge paths only)", () => {
  it("surfaces a user pack with knowledgePaths but does not require reading avatar/knowledge content", async () => {
    await writeIndex([indexEntry({})]);
    // Build a user pack on disk under a temp HOME so ~/.openclaw/agent-templates resolves to it.
    const home = await fs.mkdtemp(path.join(os.tmpdir(), "lite-home-"));
    const prevHome = process.env.HOME;
    const prevUserProfile = process.env.USERPROFILE;
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    try {
      const packDir = path.join(home, ".openclaw", "agent-templates", "packs", "zz-user-pack");
      await fs.mkdir(path.join(packDir, "KNOWLEDGE"), { recursive: true });
      await fs.writeFile(
        path.join(packDir, "template.yaml"),
        "id: zz-user-pack\nname: Ulf\ntitle: User Pack\ndomain: zz-user\ndescription: A user pack.\ncategory: ZZ User\n",
        "utf8",
      );
      await fs.writeFile(path.join(packDir, "KNOWLEDGE", "guide.md"), "big knowledge content".repeat(50), "utf8");

      const all = await listTemplatesLite();
      const up = all.find((x) => x.id === "zz-user-pack");
      expect(up).toBeDefined();
      expect(up!.source).toBe("user");
      expect(up!.knowledgePaths).toEqual(["KNOWLEDGE/guide.md"]); // path present, content never surfaced
      expect(up).not.toHaveProperty("avatarDataUrl");
    } finally {
      if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
      if (prevUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevUserProfile;
      await fs.rm(home, { recursive: true, force: true });
    }
  });
});
