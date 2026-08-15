import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const repoRoot = resolve(fileURLToPath(new URL(".", import.meta.url)), "..");
const startShPath = resolve(repoRoot, "..", "deploy", "start.sh");
const dockerfilePath = resolve(repoRoot, "..", "Dockerfile");

async function readStartSh(): Promise<string> {
  return await readFile(startShPath, "utf8");
}

/** The chowned dir list, sliced out of the tools block. */
function toolsChownBlock(startSh: string): string {
  const chownStart = startSh.indexOf("chown node:node \\");
  const chmodStart = startSh.indexOf('chmod 700 "$SERVICE_CREDENTIALS_DIR"', chownStart);
  return startSh.slice(chownStart, chmodStart);
}

/**
 * Top-level directory names the Dockerfile parks under $EASY_TOOLS, read off its
 * `ENV` lines. `PATH` is composed from the others, and bare `${EASY_TOOLS}` (with
 * no trailing segment) names the root itself, so neither contributes a name.
 */
function declaredToolPrefixes(dockerfile: string): string[] {
  const names = new Set<string>();
  for (const [, name, rawValue] of dockerfile.matchAll(/^ENV\s+([A-Z0-9_]+)=(.+)$/gm)) {
    if (name === "PATH" || name === "EASY_TOOLS") continue;
    const segment = /^"?\$\{EASY_TOOLS\}\/([^/"\s:]+)/.exec(rawValue);
    if (segment) names.add(segment[1]);
  }
  return [...names].sort();
}

/**
 * Guards the boot-time ownership of the persistent tools tree (issue #300).
 *
 * A tenant could not install `@openai/codex` because
 * `/data/state/tools/npm/lib/node_modules` was root-owned: start.sh chowned the
 * npm prefix root but nothing below it, and the recursive volume sweep that would
 * have caught the drift is marker-gated to once per PVC.
 */
describe("deploy/start.sh persistent tool ownership", () => {
  it("creates npm's global prefix skeleton, not just the manager root", async () => {
    const startSh = await readStartSh();
    const mkdirStart = startSh.indexOf("mkdir -p \\");
    const chownStart = startSh.indexOf("chown node:node \\", mkdirStart);

    expect(mkdirStart).toBeGreaterThan(-1);
    expect(chownStart).toBeGreaterThan(mkdirStart);

    // npm resolves NPM_CONFIG_PREFIX to <prefix>/lib/node_modules and <prefix>/bin.
    // Creating them here means npm never has to, so a root actor cannot own them.
    const mkdirBlock = startSh.slice(mkdirStart, chownStart);
    expect(mkdirBlock).toContain('"$TOOLS_ROOT/npm/lib/node_modules"');
    expect(mkdirBlock).toContain('"$TOOLS_ROOT/npm/bin"');
  });

  it("chowns every level of the npm prefix to node", async () => {
    const startSh = await readStartSh();
    const chownBlock = toolsChownBlock(startSh);

    // An intermediate left out here is exactly the #300 gap: `npm` was owned,
    // `npm/lib` and `npm/lib/node_modules` were not.
    for (const dir of [
      '"$TOOLS_ROOT/npm"',
      '"$TOOLS_ROOT/npm/lib"',
      '"$TOOLS_ROOT/npm/lib/node_modules"',
      '"$TOOLS_ROOT/npm/bin"',
    ]) {
      expect(chownBlock).toContain(dir);
    }
  });

  it("reclaims scope directories inside node_modules without an unbounded walk", async () => {
    const startSh = await readStartSh();

    // -maxdepth 1 is load-bearing: it repairs a root-owned `@scope` dir left by a
    // root `npm i -g` while staying off the unbounded _cacache walk that the #89
    // boot-time chown trap is about. Reusing reclaim_gateway_files keeps sandbox
    // and vault uids from being stolen.
    expect(startSh).toContain(
      'reclaim_gateway_files "$TOOLS_ROOT/npm/lib/node_modules" -maxdepth 1',
    );
  });

  it("owns the tools tree on every boot, not behind the one-time ownership marker", async () => {
    const startSh = await readStartSh();
    const gateStart = startSh.indexOf("if ownership_markers_present; then");
    const gateEnd = startSh.indexOf("\nfi\n", gateStart);
    const toolsRoot = startSh.indexOf('TOOLS_ROOT="$VAULT_STATE_DIR/tools"');
    const npmReclaim = startSh.indexOf(
      'reclaim_gateway_files "$TOOLS_ROOT/npm/lib/node_modules"',
    );

    expect(gateStart).toBeGreaterThan(-1);
    expect(gateEnd).toBeGreaterThan(gateStart);

    // The marker proves a deep sweep ran once per PVC, never that the tools tree is
    // writable now. Ownership that moves inside this gate stops repairing drift.
    expect(toolsRoot).toBeGreaterThan(gateEnd);
    expect(npmReclaim).toBeGreaterThan(gateEnd);
  });

  it("owns every persistent tool prefix the Dockerfile declares", async () => {
    const [startSh, dockerfile] = await Promise.all([
      readStartSh(),
      readFile(dockerfilePath, "utf8"),
    ]);
    const chownBlock = toolsChownBlock(startSh);
    const declared = declaredToolPrefixes(dockerfile);

    // Sanity-check the parse before trusting it to gate anything.
    expect(declared).toEqual(
      ["bin", "cargo", "go", "npm", "pip", "pipx", "pnpm", "rustup", "uv", "yarn"].sort(),
    );

    // This is the omission that produced #300: pnpm, pipx and yarn had persistent
    // prefixes in the image but no boot-time chown. A manager added to the
    // Dockerfile without a matching entry here inherits the same unwritable-dir bug.
    const unowned = declared.filter((dir) => !chownBlock.includes(`"$TOOLS_ROOT/${dir}"`));
    expect(unowned).toEqual([]);
  });

  it("owns the same tools root the Dockerfile installs into", async () => {
    const [startSh, dockerfile] = await Promise.all([
      readStartSh(),
      readFile(dockerfilePath, "utf8"),
    ]);

    // The reclaim hardcodes npm's prefix layout, so it only repairs the real install
    // path while these three agree. Moving EASY_TOOLS or NPM_CONFIG_PREFIX without
    // start.sh would leave it diligently chowning a directory nothing installs into.
    expect(dockerfile).toContain("ENV EASY_TOOLS=/data/state/tools");
    expect(dockerfile).toContain("ENV NPM_CONFIG_PREFIX=${EASY_TOOLS}/npm");
    expect(startSh).toContain('VAULT_STATE_DIR="${OPENCLAW_STATE_DIR:-/data/state}"');
    expect(startSh).toContain('TOOLS_ROOT="$VAULT_STATE_DIR/tools"');
  });
});
