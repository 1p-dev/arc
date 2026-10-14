import path from "node:path";
import { describe, expect, it } from "vitest";
import { PLAYER_ONE_STATE_DIRNAME, LEGACY_STATE_DIRNAMES, NEW_STATE_DIRNAME } from "./config-path.js";
import {
  findContaining,
  homeSpellingVariants,
  isSamePath,
  isWithin,
  relativeWithin,
  stripHomeSpellingPrefix,
} from "./paths.js";

/**
 * The canonical form persisted-path comparisons go through. Purely lexical and
 * anchored at the effective home, because these comparisons run over paths
 * that need not exist locally (a directory about to be created, a root only
 * another service's container can see). Where both sides DO exist, `realpath`
 * is the canonical form and the tree already uses it -- `infra/boundary-path.ts`
 * for the protected-path specs, `config/sessions/targets.ts` for session roots.
 */

const HOME = "/home/probe";
const env = { HOME } as NodeJS.ProcessEnv;
const homedir = () => HOME;

const under = (dirname: string, ...rest: string[]) => path.join(HOME, dirname, ...rest);

describe("homeSpellingVariants", () => {
  it("gives every spelling of a config-home path, the asked-for one first", () => {
    const asked = under(NEW_STATE_DIRNAME, "workspaces", "bay");
    expect(homeSpellingVariants(asked, env, homedir)).toEqual([
      asked,
      under(PLAYER_ONE_STATE_DIRNAME, "workspaces", "bay"),
      ...LEGACY_STATE_DIRNAMES.map((dir) => under(dir, "workspaces", "bay")),
    ]);
  });

  it("works from the Player One spelling too, and covers the root itself", () => {
    expect(homeSpellingVariants(under(PLAYER_ONE_STATE_DIRNAME), env, homedir)).toEqual([
      under(PLAYER_ONE_STATE_DIRNAME),
      under(NEW_STATE_DIRNAME),
      ...LEGACY_STATE_DIRNAMES.map((dir) => under(dir)),
    ]);
  });

  it("leaves everything else exactly alone", () => {
    // The tenant proof: a chart-owned state dir is not under the home and gains
    // no twin, so nothing here can change a tenant's answer. Nor does a
    // sibling directory whose NAME merely starts with a state dirname.
    for (const outside of [
      "/data/state/1p.json",
      "/data/workspaces/bay",
      `${HOME}/.player-one-backup/thing`,
      `${HOME}/workspace/notes.md`,
      "/srv/elsewhere",
    ]) {
      expect(homeSpellingVariants(outside, env, homedir)).toEqual([outside]);
    }
  });

  it("does not rewrite the per-workspace dot-dir deeper in a path", () => {
    // `WORKSPACE_STATE_DIRNAME` is also `.1p`. Only the segment directly
    // under the home has two spellings; a second occurrence must survive.
    const target = under(PLAYER_ONE_STATE_DIRNAME, "workspaces", "bay", ".1p", "state.json");
    expect(homeSpellingVariants(target, env, homedir)[1]).toBe(
      under(NEW_STATE_DIRNAME, "workspaces", "bay", ".1p", "state.json"),
    );
  });
});

describe("stripHomeSpellingPrefix", () => {
  const base = under(PLAYER_ONE_STATE_DIRNAME, "workspaces");

  it("strips the given spelling byte-for-byte, as a bare startsWith always did", () => {
    expect(stripHomeSpellingPrefix(base, path.join(base, "bay"), env, homedir)).toBe("/bay");
    expect(stripHomeSpellingPrefix(base, base, env, homedir)).toBe("");
  });

  it("strips the twin spelling, which is the whole point", () => {
    const persisted = under(NEW_STATE_DIRNAME, "workspaces", "bay", "engram", "memory");
    expect(stripHomeSpellingPrefix(base, persisted, env, homedir)).toBe("/bay/engram/memory");
  });

  it("returns undefined for a path under neither spelling", () => {
    expect(stripHomeSpellingPrefix(base, "/srv/elsewhere/bay", env, homedir)).toBeUndefined();
    expect(stripHomeSpellingPrefix(base, under(PLAYER_ONE_STATE_DIRNAME, "skill-data"), env, homedir)).toBeUndefined();
  });

  it("keeps a base outside the home single-spelled", () => {
    // `WORKSPACE_BASE_PATH` on a tenant. Only the exact base matches.
    const tenantBase = "/data/workspaces";
    expect(stripHomeSpellingPrefix(tenantBase, "/data/workspaces/bay", env, homedir)).toBe("/bay");
    expect(
      stripHomeSpellingPrefix(tenantBase, under(NEW_STATE_DIRNAME, "workspaces", "bay"), env, homedir),
    ).toBeUndefined();
  });
});

describe("isWithin", () => {
  const base = under(PLAYER_ONE_STATE_DIRNAME, "hooks", "transforms");
  const opts = { env, homedir, realpath: false };

  it("answers yes for the base itself and for anything under it, as a raw check did", () => {
    expect(isWithin(base, base, opts)).toBe(true);
    expect(isWithin(base, path.join(base, "t.mjs"), opts)).toBe(true);
    expect(isWithin(base, path.join(base, "sub", "t.mjs"), opts)).toBe(true);
  });

  it("answers yes across the two spellings, in both directions (deploy 93)", () => {
    // The incident: base derived under the Player One name, value persisted under
    // the old one.
    expect(isWithin(base, under(NEW_STATE_DIRNAME, "hooks", "transforms"), opts)).toBe(true);
    // And the mirror, which a host whose Player One name is the link takes.
    expect(isWithin(under(NEW_STATE_DIRNAME, "hooks", "transforms"), path.join(base, "t.mjs"), opts)).toBe(true);
  });

  it("answers yes for every legacy spelling too", () => {
    for (const legacy of LEGACY_STATE_DIRNAMES) {
      expect(isWithin(base, under(legacy, "hooks", "transforms"), opts)).toBe(true);
    }
  });

  it("still refuses a path outside every spelling", () => {
    expect(isWithin(base, "/etc/passwd", opts)).toBe(false);
    expect(isWithin(base, path.join(HOME, "elsewhere"), opts)).toBe(false);
    // A sibling directory under the same config home is still outside.
    expect(isWithin(base, under(PLAYER_ONE_STATE_DIRNAME, "hooks", "handlers"), opts)).toBe(false);
    // A traversal that lands above the base.
    expect(isWithin(base, path.join(base, "..", "..", "secrets"), opts)).toBe(false);
    // A prefix that is not a path boundary: `transforms-evil` is not inside
    // `transforms`.
    expect(isWithin(base, `${base}-evil`, opts)).toBe(false);
  });

  it("keeps a base outside the home single-spelled (tenants unchanged)", () => {
    const tenantBase = "/data/state/hooks/transforms";
    expect(isWithin(tenantBase, "/data/state/hooks/transforms/t.mjs", opts)).toBe(true);
    expect(isWithin(tenantBase, under(NEW_STATE_DIRNAME, "hooks", "transforms"), opts)).toBe(false);
  });
});

describe("isSamePath", () => {
  const opts = { env, homedir, realpath: false };

  it("reads one directory wearing both names as one directory", () => {
    expect(isSamePath(under(PLAYER_ONE_STATE_DIRNAME), under(NEW_STATE_DIRNAME), opts)).toBe(true);
    expect(
      isSamePath(
        under(NEW_STATE_DIRNAME, "extensions", "voice-call"),
        under(PLAYER_ONE_STATE_DIRNAME, "extensions", "voice-call"),
        opts,
      ),
    ).toBe(true);
  });

  it("still separates two genuinely different paths", () => {
    expect(isSamePath(under(PLAYER_ONE_STATE_DIRNAME), under(PLAYER_ONE_STATE_DIRNAME, "extensions"), opts)).toBe(false);
    expect(isSamePath(under(PLAYER_ONE_STATE_DIRNAME), "/data/state", opts)).toBe(false);
    expect(isSamePath("/data/state", "/data/state-old", opts)).toBe(false);
  });
});

describe("relativeWithin", () => {
  const base = under(PLAYER_ONE_STATE_DIRNAME, "workspaces", "bay");
  const opts = { env, homedir, realpath: false };

  it("returns the remainder against the spelling that MATCHED, not the one asked for", () => {
    // The coupling this function exists to remove. Testing containment over
    // both spellings and then computing `path.relative` against the given base
    // yields a correct yes and a remainder that climbs out of the tree.
    const persisted = under(NEW_STATE_DIRNAME, "workspaces", "bay", "flows", "FLOW.md");
    expect(relativeWithin(base, persisted, opts)).toBe(path.join("flows", "FLOW.md"));
    expect(path.relative(base, persisted)).not.toBe(path.join("flows", "FLOW.md"));
  });

  it("returns the empty string for the base itself, in either spelling", () => {
    expect(relativeWithin(base, base, opts)).toBe("");
    expect(relativeWithin(base, under(NEW_STATE_DIRNAME, "workspaces", "bay"), opts)).toBe("");
  });

  it("gives the identical remainder the raw call gave when the spellings already agree", () => {
    const same = path.join(base, "flows", "FLOW.md");
    expect(relativeWithin(base, same, opts)).toBe(path.relative(base, same));
  });

  it("returns null for a path outside every spelling", () => {
    expect(relativeWithin(base, "/etc/passwd", opts)).toBeNull();
    expect(relativeWithin(base, under(PLAYER_ONE_STATE_DIRNAME, "workspaces"), opts)).toBeNull();
    expect(relativeWithin(base, `${base}-archive`, opts)).toBeNull();
  });
});

describe("findContaining", () => {
  const opts = { env, homedir, realpath: false };
  const outer = under(NEW_STATE_DIRNAME, "workspaces", "bay");
  const inner = under(NEW_STATE_DIRNAME, "workspaces", "bay", "projects", "alpha");

  it("returns the LONGEST containing root, with the remainder measured against it", () => {
    const target = under(PLAYER_ONE_STATE_DIRNAME, "workspaces", "bay", "projects", "alpha", "notes.txt");
    expect(findContaining([outer, inner], target, opts)).toEqual({
      root: inner,
      relative: "notes.txt",
    });
  });

  it("returns the root exactly as it was given, never rewritten to the other spelling", () => {
    // A persisted row keeps its own spelling: the caller stores it back, and
    // rewriting it here would be the migration this design refuses to do.
    const target = under(PLAYER_ONE_STATE_DIRNAME, "workspaces", "bay", "notes.txt");
    expect(findContaining([outer], target, opts)?.root).toBe(outer);
  });

  it("returns null when no root contains the candidate", () => {
    expect(findContaining([outer, inner], "/etc/passwd", opts)).toBeNull();
    expect(findContaining([], under(PLAYER_ONE_STATE_DIRNAME, "workspaces", "bay"), opts)).toBeNull();
  });
});
