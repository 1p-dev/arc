import path from "node:path";
import { describe, expect, it } from "vitest";
import { EASY_STATE_DIRNAME, LEGACY_STATE_DIRNAMES, NEW_STATE_DIRNAME } from "./config-path.js";
import {
  homeSpellingVariants,
  isWithinAnyHomeSpelling,
  stripHomeSpellingPrefix,
} from "./path-spellings.js";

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
      under(EASY_STATE_DIRNAME, "workspaces", "bay"),
      ...LEGACY_STATE_DIRNAMES.map((dir) => under(dir, "workspaces", "bay")),
    ]);
  });

  it("works from the Easy spelling too, and covers the root itself", () => {
    expect(homeSpellingVariants(under(EASY_STATE_DIRNAME), env, homedir)).toEqual([
      under(EASY_STATE_DIRNAME),
      under(NEW_STATE_DIRNAME),
      ...LEGACY_STATE_DIRNAMES.map((dir) => under(dir)),
    ]);
  });

  it("leaves everything else exactly alone", () => {
    // The tenant proof: a chart-owned state dir is not under the home and gains
    // no twin, so nothing here can change a tenant's answer. Nor does a
    // sibling directory whose NAME merely starts with a state dirname.
    for (const outside of [
      "/data/state/openclaw.json",
      "/data/workspaces/bay",
      `${HOME}/.openclaw-backup/thing`,
      `${HOME}/workspace/notes.md`,
      "/srv/elsewhere",
    ]) {
      expect(homeSpellingVariants(outside, env, homedir)).toEqual([outside]);
    }
  });

  it("does not rewrite the per-workspace dot-dir deeper in a path", () => {
    // `WORKSPACE_STATE_DIRNAME` is also `.openclaw`. Only the segment directly
    // under the home has two spellings; a second occurrence must survive.
    const target = under(EASY_STATE_DIRNAME, "workspaces", "bay", ".openclaw", "state.json");
    expect(homeSpellingVariants(target, env, homedir)[1]).toBe(
      under(NEW_STATE_DIRNAME, "workspaces", "bay", ".openclaw", "state.json"),
    );
  });
});

describe("stripHomeSpellingPrefix", () => {
  const base = under(EASY_STATE_DIRNAME, "workspaces");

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
    expect(
      stripHomeSpellingPrefix(base, under(EASY_STATE_DIRNAME, "skill-data"), env, homedir),
    ).toBeUndefined();
  });

  it("keeps a base outside the home single-spelled", () => {
    // `WORKSPACE_BASE_PATH` on a tenant. Only the exact base matches.
    const tenantBase = "/data/workspaces";
    expect(stripHomeSpellingPrefix(tenantBase, "/data/workspaces/bay", env, homedir)).toBe("/bay");
    expect(
      stripHomeSpellingPrefix(
        tenantBase,
        under(NEW_STATE_DIRNAME, "workspaces", "bay"),
        env,
        homedir,
      ),
    ).toBeUndefined();
  });
});

describe("isWithinAnyHomeSpelling", () => {
  const base = under(EASY_STATE_DIRNAME, "hooks", "transforms");

  it("answers yes for the base itself and for anything under it, as a raw check did", () => {
    expect(isWithinAnyHomeSpelling(base, base, env, homedir)).toBe(true);
    expect(isWithinAnyHomeSpelling(base, path.join(base, "t.mjs"), env, homedir)).toBe(true);
    expect(isWithinAnyHomeSpelling(base, path.join(base, "sub", "t.mjs"), env, homedir)).toBe(true);
  });

  it("answers yes across the two spellings, in both directions (deploy 93)", () => {
    // The incident: base derived under the Easy name, value persisted under
    // the old one.
    expect(
      isWithinAnyHomeSpelling(base, under(NEW_STATE_DIRNAME, "hooks", "transforms"), env, homedir),
    ).toBe(true);
    // And the mirror, which a host whose Easy name is the link takes.
    expect(
      isWithinAnyHomeSpelling(
        under(NEW_STATE_DIRNAME, "hooks", "transforms"),
        path.join(base, "t.mjs"),
        env,
        homedir,
      ),
    ).toBe(true);
  });

  it("answers yes for every legacy spelling too", () => {
    for (const legacy of LEGACY_STATE_DIRNAMES) {
      expect(
        isWithinAnyHomeSpelling(base, under(legacy, "hooks", "transforms"), env, homedir),
      ).toBe(true);
    }
  });

  it("still refuses a path outside every spelling", () => {
    expect(isWithinAnyHomeSpelling(base, "/etc/passwd", env, homedir)).toBe(false);
    expect(isWithinAnyHomeSpelling(base, path.join(HOME, "elsewhere"), env, homedir)).toBe(false);
    // A sibling directory under the same config home is still outside.
    expect(
      isWithinAnyHomeSpelling(base, under(EASY_STATE_DIRNAME, "hooks", "handlers"), env, homedir),
    ).toBe(false);
    // A traversal that lands above the base.
    expect(
      isWithinAnyHomeSpelling(base, path.join(base, "..", "..", "secrets"), env, homedir),
    ).toBe(false);
    // A prefix that is not a path boundary: `transforms-evil` is not inside
    // `transforms`.
    expect(isWithinAnyHomeSpelling(base, `${base}-evil`, env, homedir)).toBe(false);
  });

  it("keeps a base outside the home single-spelled (tenants unchanged)", () => {
    const tenantBase = "/data/state/hooks/transforms";
    expect(
      isWithinAnyHomeSpelling(tenantBase, "/data/state/hooks/transforms/t.mjs", env, homedir),
    ).toBe(true);
    expect(
      isWithinAnyHomeSpelling(
        tenantBase,
        under(NEW_STATE_DIRNAME, "hooks", "transforms"),
        env,
        homedir,
      ),
    ).toBe(false);
  });
});
