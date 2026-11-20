import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AppRoots } from "./folders.js";

export const PROJECT_A = "11111111-1111-4111-8111-111111111111";
export const PROJECT_B = "22222222-2222-4222-8222-222222222222";
/** A project with no default workspace. */
export const PROJECT_NONE = "33333333-3333-4333-8333-333333333333";

export function manifestFor(name: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name,
    title: `App ${name}`,
    description: `The ${name} app.`,
    places: ["page", "panel", "tile"],
    methods: ["journal.query"],
    ...extra,
  };
}

/** Writes a good app folder (app.json and index.html) at `root/name`. */
export function writeAppFolder(root: string, name: string, extra: Record<string, unknown> = {}): string {
  const dir = path.join(root, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "app.json"), JSON.stringify(manifestFor(name, extra)));
  writeFileSync(path.join(dir, "index.html"), `<!doctype html><title>${name}</title>`);
  return dir;
}

/**
 * Temporary Arc and project roots: projects A and B each have a workspace folder (`workspace(id)`, its `apps/` is
 * `project(id)`), PROJECT_NONE has none. `protectedPaths` is the workspaces' protection list, empty unless a test
 * fills it.
 */
export function tempAppRoots(): {
  base: string;
  arc: string;
  workspace: (id: string) => string;
  project: (id: string) => string;
  protectedPaths: string[];
  roots: AppRoots;
  done: () => void;
} {
  const base = mkdtempSync(path.join(tmpdir(), "player-one-apps-"));
  const arc = path.join(base, "arc-apps");
  mkdirSync(arc);
  const workspace = (id: string) => path.join(base, "workspaces", id);
  const project = (id: string) => path.join(workspace(id), "apps");
  for (const id of [PROJECT_A, PROJECT_B]) {
    mkdirSync(workspace(id), { recursive: true });
  }
  const protectedPaths: string[] = [];
  return {
    base,
    arc,
    workspace,
    project,
    protectedPaths,
    roots: {
      arcDir: () => arc,
      // RED-RUN ONLY: the old roots' shape, so the new tests run against the code before the fixes.
      projectDir: async (id: string) => (id === PROJECT_NONE ? null : project(id)),
      projectWorkspace: async (id) =>
        id === PROJECT_NONE
          ? null
          : { root: workspace(id), protection: { protectedPaths, protectedExact: [], immutablePaths: [] } },
    },
    done: () => rmSync(base, { recursive: true, force: true }),
  };
}

export function goodFiles(name: string, extra: Record<string, unknown> = {}): Array<{ path: string; content: string }> {
  return [
    { path: "app.json", content: JSON.stringify(manifestFor(name, extra)) },
    { path: "index.html", content: '<!doctype html><script src="js/app.js"></script>' },
    { path: "js/app.js", content: "console.log('hi')" },
  ];
}
