/**
 * Four slugs are reserved for new Memory Spaces (Frank, 2026-11-20, ruling 4
 * for repository spaces): `fold`, `fold-space`, `fold-source` and
 * `manual-fold` read as the start of a memory ref, so a space created or
 * registered by a caller may not take one. A space already registered keeps
 * its slug, and the registry's own register (the boot scans, a restore) never
 * refuses one. Over the real orchestration store.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RESERVED_MEMORY_SPACE_SLUGS, isReservedMemorySpaceSlug } from "../canon/memory-space-reserved-slugs.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../player-one-db/orchestration-store.js";
import { reservedSlugRefusal } from "./memory-space-reserved-slug.js";
import { createMemorySystemRegisterTool } from "./memory-system-manage.js";
import { registerMemorySystem } from "./memory-systems.js";

let scratch = "";

beforeEach(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "memory-space-reserved-slug-"));
  setPlayerOneDbPathForTests(path.join(scratch, "1p.db"));
  setOrchestrationDbPathForTests(path.join(scratch, "orchestration.db"));
});

afterEach(() => {
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  fs.rmSync(scratch, { recursive: true, force: true });
});

function contractFiles(slug: string): string {
  const root = path.join(scratch, "workspace", slug);
  fs.mkdirSync(path.join(root, "system"), { recursive: true });
  for (const file of ["README.md", "READ.md", "WRITE.md"]) {
    fs.writeFileSync(path.join(root, file), `# ${slug}\n`);
  }
  fs.writeFileSync(
    path.join(root, "system", "access.json"),
    JSON.stringify({ audience: "internal", owners: [], agents: { "*": { r: true, w: false, s: true } } }),
  );
  return root;
}

describe("the reserved slugs", () => {
  it("are the four that read as the start of a memory ref, and nothing else", () => {
    expect([...RESERVED_MEMORY_SPACE_SLUGS].sort()).toEqual(["fold", "fold-source", "fold-space", "manual-fold"]);
    expect(isReservedMemorySpaceSlug("FOLD")).toBe(true);
    for (const slug of ["fold-notes", "folder", "fold-community", "arc", "manual"]) {
      expect(isReservedMemorySpaceSlug(slug)).toBe(false);
    }
  });

  it("refuse a new space with a code, what was tried and a slug to use instead, quoting the slug", () => {
    const refusal = reservedSlugRefusal("fold-space");
    expect(refusal).toMatchObject({ code: "memory_space_slug_reserved", details: { suggested: "fold-space-notes" } });
    expect(refusal?.message).toContain('"fold-space"');
    expect(refusal?.message).toContain('"fold-space-notes"');
    expect(refusal?.message).toContain("Nothing was created");
  });

  it("refuse the register tool for a new space before it reads anything on disk", async () => {
    const tool = createMemorySystemRegisterTool();
    const result = await tool.execute("call-1", {
      slug: "manual-fold",
      workspace_path: path.join(scratch, "workspace"),
      system_root: path.join(scratch, "nowhere"),
    });
    expect(result).toMatchObject({ status: "error", error: "memory_space_slug_reserved" });
  });

  it("are kept by a space already registered under one, which the registry's own register never refuses", () => {
    const root = contractFiles("fold");
    expect(() =>
      registerMemorySystem({ slug: "fold", workspace_path: path.join(scratch, "workspace"), system_root: root }),
    ).not.toThrow();
    expect(reservedSlugRefusal("fold")).toBeNull();
  });
});
