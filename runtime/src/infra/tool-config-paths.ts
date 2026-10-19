import path from "node:path";

/**
 * The per-user configuration of the programs the gateway runs for itself:
 * git (workspace init, marketplace clone, self-update), the package managers
 * skills-install and plugin installs drive (npm, pnpm, yarn, bun, brew, go,
 * uv) and pip. Each reads these files when the gateway starts it, so a file an
 * agent's file tools wrote here would change what that program does as the
 * gateway user, the same class as an AWS profile's endpoint_url
 * (infra/agent-protected-path.ts protects them all; #14 review, round 4).
 * Commands an agent runs are not covered by the file policy and can still
 * change them.
 *
 * Trees are protected whole, files exactly. Per-user config dirs sit under
 * `~/.config` on Linux, under `~/Library/...` on macOS, and under a host-set
 * XDG_CONFIG_HOME (config and skill env refuse it, so only the host sets it).
 */
export type ToolConfigPaths = { trees: string[]; files: string[] };

/** Directories under a config root (`~/.config`, XDG_CONFIG_HOME). */
const CONFIG_ROOT_TREES = ["git", "pip", "uv", "pnpm", "go", "homebrew"] as const;

/** Dot-files and dot-dirs directly under a home. */
const HOME_FILES = [".gitconfig", ".git-credentials", ".npmrc", ".yarnrc", ".yarnrc.yml", ".bunfig.toml"] as const;
const HOME_TREES = [".pip", ".homebrew"] as const;

/** macOS per-user config locations for the same tools. */
const MACOS_LIBRARY_TREES = [
  path.join("Library", "Application Support", "pip"),
  path.join("Library", "Application Support", "go"),
  path.join("Library", "Preferences", "pnpm"),
] as const;

export function gatewayToolConfigPaths(params: { homes: readonly string[]; xdgConfigHome?: string }): ToolConfigPaths {
  const trees = new Set<string>();
  const files = new Set<string>();
  const configRoots = new Set<string>();
  for (const home of params.homes) {
    configRoots.add(path.join(home, ".config"));
    for (const name of HOME_FILES) {
      files.add(path.join(home, name));
    }
    for (const name of HOME_TREES) {
      trees.add(path.join(home, name));
    }
    for (const rel of MACOS_LIBRARY_TREES) {
      trees.add(path.join(home, rel));
    }
  }
  const xdg = params.xdgConfigHome?.trim();
  if (xdg) {
    configRoots.add(xdg);
  }
  for (const root of configRoots) {
    for (const name of CONFIG_ROOT_TREES) {
      trees.add(path.join(root, name));
    }
  }
  return { trees: [...trees], files: [...files] };
}
