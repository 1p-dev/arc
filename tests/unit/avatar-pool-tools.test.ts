import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const paths = vi.hoisted(() => ({ poolDir: "" }));

// The pool lives with the PACKAGE, not under HOME, so pointing HOME at a temp
// dir does not redirect it -- the first draft of this test happily read the
// real 163-avatar pool and asserted against it.
vi.mock("../../easyclaw/src/canon/avatar-assets.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveAvatarPoolDir: () => paths.poolDir,
}));

type BrowseModule = typeof import("../../easyclaw/src/agents/tools/avatar-browse-tool.js");

/**
 * CHUNK 13 PIN -- avatar_browse, which had no test at all.
 *
 * It is how an agent picks a face for a new agent, and the one thing it must
 * get right is the duplicate-face guard: an avatar another agent on this
 * instance already wears must not be offered again, or the operator ends up
 * with two identical-looking agents and no way to tell them apart in a chat
 * list. That guard works by content HASH, not by slug, so it survives the same
 * image appearing under two names.
 */

let home: string;
const savedEnv: Record<string, string | undefined> = {};

function poolDir() {
  return paths.poolDir;
}

function writePool(entries: Array<{ slug: string; bytes: string; category?: string; gender?: string }>) {
  const dir = poolDir();
  fs.mkdirSync(dir, { recursive: true });
  const avatars = entries.map((e) => ({
    slug: e.slug,
    name: e.slug,
    gender: e.gender ?? "female",
    description: `${e.slug} description`,
    category: e.category ?? "general",
  }));
  fs.writeFileSync(
    path.join(dir, "index.json"),
    JSON.stringify({ count: avatars.length, avatars }),
  );
  for (const e of entries) fs.writeFileSync(path.join(dir, `${e.slug}.webp`), e.bytes);
}

/**
 * Re-import per call. The module memoises the pool index AND the pool image
 * hashes at module scope -- correct in production, where the pool is static per
 * deploy, and fatal to a test that changes the pool between cases: the first
 * read would be the only read.
 */
async function browse(params: Record<string, unknown> = {}) {
  // `vi.resetModules()` is NOT enough: the pool cache is held on a process-wide
  // singleton, so a fresh module object still sees the previous read.
  const { createAvatarBrowseTool, clearAvatarPoolCacheForTests } = (await import(
    "../../easyclaw/src/agents/tools/avatar-browse-tool.js"
  )) as BrowseModule;
  clearAvatarPoolCacheForTests();
  const result = await createAvatarBrowseTool().execute("call", params);
  return JSON.parse((result.content[0] as { text: string }).text);
}

beforeAll(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "avatar-pool-"));
  for (const key of ["HOME", "OPENCLAW_STATE_DIR", "OPENCLAW_CONFIG_PATH"]) {
    savedEnv[key] = process.env[key];
  }
  process.env.HOME = home;
  process.env.OPENCLAW_STATE_DIR = path.join(home, ".openclaw");
  delete process.env.OPENCLAW_CONFIG_PATH;
  fs.mkdirSync(path.join(home, ".openclaw"), { recursive: true });
});

afterAll(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(home, { recursive: true, force: true });
});

beforeEach(() => {
  paths.poolDir = fs.mkdtempSync(path.join(home, "pool-"));
  fs.writeFileSync(
    path.join(home, ".openclaw", "openclaw.json"),
    JSON.stringify({ agents: { list: [] } }),
  );
});

describe("avatar_browse", () => {
  it("returns the pool with a relative image URL and never inlines bytes", async () => {
    writePool([{ slug: "ada", bytes: "AAAA" }]);
    const out = await browse();
    expect(out.avatars).toHaveLength(1);
    expect(out.avatars[0]).toMatchObject({ slug: "ada", name: "ada" });
    expect(out.avatars[0].imageUrl).toContain("ada");
    // A base64 preview here would flood the model's context.
    expect(JSON.stringify(out)).not.toContain("base64");
  });

  it("filters by gender, category and free text", async () => {
    writePool([
      { slug: "ada", bytes: "A", gender: "female", category: "engineering" },
      { slug: "bob", bytes: "B", gender: "male", category: "support" },
    ]);
    expect((await browse({ gender: "male" })).avatars.map((a: any) => a.slug)).toEqual(["bob"]);
    expect((await browse({ category: "ENGIN" })).avatars.map((a: any) => a.slug)).toEqual(["ada"]);
    // Free text is a substring match across name, description AND category, so
    // it is broader than it looks: "bob desc" still matches "bob description".
    expect((await browse({ query: "bob desc" })).avatars.map((a: any) => a.slug)).toEqual(["bob"]);
    expect((await browse({ query: "bob" })).avatars.map((a: any) => a.slug)).toEqual(["bob"]);
    expect((await browse({ query: "nothing matches this" })).avatars).toHaveLength(0);
  });

  it("clamps the limit to at least 1 and at most 25", async () => {
    writePool(Array.from({ length: 30 }, (_, i) => ({ slug: `a${i}`, bytes: `b${i}` })));
    expect((await browse({ limit: 0 })).avatars.length).toBe(10); // falsy -> default
    expect((await browse({ limit: -5 })).avatars.length).toBe(1);
    expect((await browse({ limit: 999 })).avatars.length).toBe(25);
    expect((await browse({})).avatars.length).toBe(10);
  });

  it("reports the true total, not the page size", async () => {
    writePool(Array.from({ length: 12 }, (_, i) => ({ slug: `a${i}`, bytes: `b${i}` })));
    const out = await browse({ limit: 3 });
    expect(out.avatars).toHaveLength(3);
    expect(out.total).toBe(12);
  });

  it("survives a missing or unreadable pool index", async () => {
    fs.rmSync(poolDir(), { recursive: true, force: true });
    const out = await browse();
    expect(out.avatars).toEqual([]);
    expect(out.total).toBe(0);
  });
});
