import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  accessJsonPath,
  accessJsonWritePath,
  contractFilesPresent,
  isLegacyEngramCandidate,
  parseAccessJson,
} from "../../easyclaw/src/knowledge/memory-systems.js";

/**
 * The Memory Space ACL document and the layout that decides which copy of it is
 * read, pinned before `memory-systems.ts` moves.
 *
 * `access.json` is the whole access boundary for a Memory Space: audience,
 * owners, and a per-agent read/write/search row with a mandatory `*` fallback.
 * Two things about it fail silently and neither raises anything:
 *
 * - the parser is fail-CLOSED by contract, and every loosening is invisible. A
 *   missing `*` row accepted as "no fallback" would leave the caller reading
 *   `undefined` and treating it as false or true depending on the call site; a
 *   non-boolean `r` accepted as truthy would grant read to whoever wrote the
 *   file. So each refusal is pinned beside a document that must still parse.
 * - the document lives at `system/access.json` on modern spaces and at
 *   `<root>/access.json` on ones created before the split. Resolving to the
 *   WRONG one reads a stale ACL and reports it as the live one. Reads prefer
 *   the new location and fall back; writes are always canonical, so an edit
 *   never lands back in the legacy file.
 *
 * `s` (search) is the youngest flag: older documents predate it, and it defaults
 * to `r` so the prior behaviour -- anyone with read was auto-included in
 * `context_search` -- is preserved rather than silently revoked on upgrade.
 */

let root: string;

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), "memory-access-json-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function write(relativePath: string, contents: string): void {
  const absolute = path.join(root, relativePath);
  mkdirSync(path.dirname(absolute), { recursive: true });
  writeFileSync(absolute, contents);
}

const VALID = JSON.stringify({
  audience: "internal",
  owners: ["main"],
  agents: { "*": { r: true, w: false }, main: { r: true, w: true } },
});

describe("parseAccessJson", () => {
  it("accepts a well-formed document and normalises what it keeps", () => {
    const result = parseAccessJson(VALID);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value).toEqual({
      audience: "internal",
      owners: ["main"],
      agents: {
        "*": { r: true, w: false, s: true },
        main: { r: true, w: true, s: true },
      },
    });
  });

  it("defaults the search flag to read, so an upgrade does not silently revoke search", () => {
    const result = parseAccessJson(
      JSON.stringify({
        audience: "public",
        owners: [],
        agents: { "*": { r: false, w: false }, reader: { r: true, w: false } },
      }),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.agents["*"].s).toBe(false);
    expect(result.value.agents.reader.s).toBe(true);
  });

  it("honours an explicit search flag over the read default, in both directions", () => {
    const result = parseAccessJson(
      JSON.stringify({
        audience: "internal",
        owners: [],
        agents: {
          "*": { r: true, w: false, s: false },
          searcher: { r: false, w: false, s: true },
        },
      }),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.agents["*"].s).toBe(false);
    expect(result.value.agents.searcher.s).toBe(true);
  });

  it("discards the retired promote flag rather than carrying it forward", () => {
    const result = parseAccessJson(
      JSON.stringify({
        audience: "internal",
        owners: [],
        agents: { "*": { r: true, w: false, p: true } },
      }),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.agents["*"]).toEqual({ r: true, w: false, s: true });
    expect(result.value.agents["*"]).not.toHaveProperty("p");
  });

  it("refuses a document it cannot vouch for, and says which rule failed", () => {
    for (const [label, raw, fragment] of [
      ["not JSON", "{ nope", "invalid JSON"],
      // An array IS an object to `typeof`, so it is refused a step later, by
      // the audience rule, and the message says so. Pinned as it stands: the
      // outcome is the refusal, and a move is not the commit that retunes the
      // wording.
      ["a JSON array", JSON.stringify([]), "audience must be"],
      ["a JSON array of rows", JSON.stringify([{ audience: "internal" }]), "audience must be"],
      ["JSON null", "null", "root must be an object"],
      ["a JSON string", JSON.stringify("internal"), "root must be an object"],
      [
        "an unknown audience",
        JSON.stringify({ audience: "everyone", agents: { "*": { r: true, w: false } } }),
        "audience must be",
      ],
      [
        "a missing audience",
        JSON.stringify({ agents: { "*": { r: true, w: false } } }),
        "audience must be",
      ],
      ["agents missing", JSON.stringify({ audience: "internal" }), "agents must be an object"],
      [
        "agents as an array",
        JSON.stringify({ audience: "internal", agents: [] }),
        "agents must include a '*' fallback row",
      ],
      [
        "no fallback row",
        JSON.stringify({ audience: "internal", agents: { main: { r: true, w: true } } }),
        "'*' fallback row",
      ],
      [
        "a non-boolean read flag",
        JSON.stringify({ audience: "internal", agents: { "*": { r: "yes", w: false } } }),
        'agent "*" must have boolean r/w flags',
      ],
      [
        "a missing write flag",
        JSON.stringify({ audience: "internal", agents: { "*": { r: true } } }),
        'agent "*" must have boolean r/w flags',
      ],
      [
        "a named agent with a bad flag beside a valid fallback",
        JSON.stringify({
          audience: "internal",
          agents: { "*": { r: true, w: false }, main: { r: true, w: 1 } },
        }),
        'agent "main" must have boolean r/w flags',
      ],
    ] as const) {
      const result = parseAccessJson(raw);

      expect(result.ok, label).toBe(false);
      if (result.ok) continue;
      expect(result.error, label).toContain(fragment);
    }

    // The control: the valid document still parses, so the refusals above are
    // the rules and not a dead parser.
    expect(parseAccessJson(VALID).ok).toBe(true);
  });

  it("keeps only string owners rather than refusing the document over one", () => {
    // Owners are advisory metadata; a stray entry must not lock an operator out
    // of a Memory Space whose agent rows are perfectly valid.
    const result = parseAccessJson(
      JSON.stringify({
        audience: "internal",
        owners: ["main", 7, null, { name: "x" }, "coordinator"],
        agents: { "*": { r: true, w: false } },
      }),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.owners).toEqual(["main", "coordinator"]);
  });

  it("treats a missing owners list as empty, not as an error", () => {
    const result = parseAccessJson(
      JSON.stringify({ audience: "public", agents: { "*": { r: true, w: false } } }),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.owners).toEqual([]);
  });
});

describe("where the ACL is read from and written to", () => {
  it("prefers the modern location and falls back to the legacy one for reads", () => {
    write("access.json", VALID);
    expect(accessJsonPath(root)).toBe(path.join(root, "access.json"));

    write("system/access.json", VALID);
    // Both present: the modern one wins, so a space mid-upgrade is never read
    // from the stale copy.
    expect(accessJsonPath(root)).toBe(path.join(root, "system", "access.json"));
  });

  it("defaults a read to the modern path when neither file exists", () => {
    expect(accessJsonPath(root)).toBe(path.join(root, "system", "access.json"));
  });

  it("always writes to the canonical path, even while a legacy file is present", () => {
    write("access.json", VALID);

    expect(accessJsonWritePath(root)).toBe(path.join(root, "system", "access.json"));
    // The two disagree exactly here, which is the point: an edit must not land
    // back in the legacy file and leave two ACLs on disk.
    expect(accessJsonWritePath(root)).not.toBe(accessJsonPath(root));
  });
});

describe("contract files and the legacy engram shape", () => {
  function writeContracts(): void {
    for (const name of ["README.md", "READ.md", "WRITE.md"]) write(name, `# ${name}`);
  }

  it("requires all three root contracts plus an access.json in either location", () => {
    expect(contractFilesPresent(root)).toBe(false);

    writeContracts();
    expect(contractFilesPresent(root), "no access.json yet").toBe(false);

    write("access.json", VALID);
    expect(contractFilesPresent(root), "legacy location counts").toBe(true);

    rmSync(path.join(root, "access.json"));
    write("system/access.json", VALID);
    expect(contractFilesPresent(root), "modern location counts").toBe(true);
  });

  it("refuses when any single root contract is missing", () => {
    write("system/access.json", VALID);
    for (const name of ["README.md", "READ.md", "WRITE.md"]) write(name, "x");
    expect(contractFilesPresent(root)).toBe(true);

    for (const missing of ["README.md", "READ.md", "WRITE.md"]) {
      rmSync(path.join(root, missing));
      expect(contractFilesPresent(root), `without ${missing}`).toBe(false);
      write(missing, "x");
    }
  });

  it("recognises an un-upgraded engram v1 layout by all four of its marks", () => {
    expect(isLegacyEngramCandidate(root), "empty directory").toBe(false);

    write("memory.md", "# memory");
    expect(isLegacyEngramCandidate(root), "no inbox or concepts").toBe(false);

    mkdirSync(path.join(root, "inbox"));
    expect(isLegacyEngramCandidate(root), "no concepts").toBe(false);

    mkdirSync(path.join(root, "concepts"));
    expect(isLegacyEngramCandidate(root), "all four marks").toBe(true);
  });

  it("stops calling it a candidate once the contracts are in place", () => {
    write("memory.md", "# memory");
    mkdirSync(path.join(root, "inbox"));
    mkdirSync(path.join(root, "concepts"));
    expect(isLegacyEngramCandidate(root)).toBe(true);

    // An upgraded space must not be offered for upgrade again: the second pass
    // is what would overwrite contracts an operator has since edited.
    for (const name of ["README.md", "READ.md", "WRITE.md"]) write(name, "x");
    write("system/access.json", VALID);
    expect(isLegacyEngramCandidate(root)).toBe(false);
  });

  it("answers false for a path that does not exist rather than throwing", () => {
    expect(isLegacyEngramCandidate(path.join(root, "absent"))).toBe(false);
  });
});
